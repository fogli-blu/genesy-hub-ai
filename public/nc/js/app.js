import { INITIAL_COMMESSE, INITIAL_GIOBBY_DOCS, INITIAL_MEMOS, SEDI_CONFIG, WORKINGS_CATALOG } from './demo-data.js';
import { computeCompletionPct } from './completion.js';
import {
  generatePrintHtml,
  generateCsvContent,
  isCommessaInMagazzino as isCommessaInMagazzinoCore,
  extractWarehouseArticles,
  summarizeWarehouseTotalsByUom,
  summarizeWarehouseValuation,
  generateWarehouseXlsxBlob
} from './print.js';

const DEMO_STORAGE_KEY = 'nuovo_cruscotto_fase_c_demo_v2';
const HUB_COLLAPSED_KEY = 'nuovo_cruscotto_hub_collapsed';
const PIN_STORAGE_KEY = 'nuovo_cruscotto_auth_pin_v1';
const TODAY_STR = '2026-11-16';

function getMagazzinoDefaultDate() {
  if (state.dataMode === 'genesy_live') {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome' }).format(new Date());
  }
  return TODAY_STR;
}

const MATERIAL_STATUS_META = {
  da_ordinare: { label: 'Da ordinare', cls: 'badge-blocked' },
  ordinato: { label: 'Ordinato', cls: 'badge-active' },
  in_attesa: { label: 'In attesa', cls: 'date-neutral' },
  in_ritardo: { label: 'In ritardo', cls: 'date-red' },
  ricevuto_doc: { label: 'Ricevuto doc. (EM)', cls: 'badge-verify' },
  verificato_fisico: { label: 'Verificato fisico', cls: 'badge-active' },
  pronto: { label: 'Pronto commessa', cls: 'badge-ready' },
  da_verificare: { label: 'Da verificare', cls: 'badge-verify' }
};

const state = {
  dataMode: 'demo',
  commesse: [],
  giobbyDocs: [],
  giacenza26Stock: [],
  italwoodStock: [],
  createDdtWarehouseFilter: 'ALL',
  memos: [],
  auditLog: [],
  hubView: 'dashboard',
  hubCollapsed: false,
  selectedSede: 'romagna',
  activeTab: 'active',
  kpiFilter: null,
  searchQuery: '',
  purchaseTypeFilter: 'ALL',
  selectedAgent: 'ALL',
  selectedSupplier: 'ALL',
  onlyWithAlerts: false,
  onlyWithFtv: false,
  deadlineSort: null,
  clientSort: null,
  currentUser: 'ADMIN',
  authPin: '',
  authRole: 'ADMIN',
  authLabel: '',
  selectedPrintIds: new Set(),
  selectedQueueId: null,
  selectedDocIdsToLink: new Set(),
  activeCommessaId: null,
  modalDraft: null,
  giobbyVendors: null,
  createOfCommessaId: null,
  warehouseValuations: {},
  warehouseExclusions: {},
  invoicePdfDraft: null,
  autoValueGiobbyDraft: null,
  pendingDownloadInvoices: [],
  autoPromptedDownloadKeys: new Set(),
  magazzinoFilters: {
    fromDate: '',
    asOfDate: TODAY_STR,
    supplier: 'ALL',
    product: 'ALL',
    client: 'ALL',
    valuation: 'ALL',
    search: '',
    sortBy: 'em_date',
    sortDir: 'desc'
  }
};

function formatEur(val) {
  if (val === null || val === undefined || val === '' || Number.isNaN(Number(val))) return '—';
  return Number(val).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
}

const clone = obj => JSON.parse(JSON.stringify(obj));

function readStoredPin() {
  try {
    localStorage.removeItem(PIN_STORAGE_KEY);
    return sessionStorage.getItem(PIN_STORAGE_KEY) || '';
  } catch (_) {
    return '';
  }
}

function saveStoredPin(pin) {
  try {
    sessionStorage.setItem(PIN_STORAGE_KEY, pin);
    localStorage.removeItem(PIN_STORAGE_KEY);
  } catch (_) {}
}

function clearStoredPin() {
  try {
    sessionStorage.removeItem(PIN_STORAGE_KEY);
    localStorage.removeItem(PIN_STORAGE_KEY);
  } catch (_) {}
}

function openPinModal(errorMsg = '') {
  const overlay = document.getElementById('pinLoginOverlay');
  const inp = document.getElementById('pinInput');
  const errEl = document.getElementById('pinErrorMsg');
  if (errEl) {
    if (errorMsg) {
      errEl.textContent = errorMsg;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }
  if (overlay) overlay.classList.remove('hidden');
  if (inp) {
    inp.value = '';
    setTimeout(() => inp.focus(), 30);
  }
}

function closePinModal() {
  const overlay = document.getElementById('pinLoginOverlay');
  if (overlay) overlay.classList.add('hidden');
}

function applyAuthIdentity(auth) {
  state.authRole = auth?.role || 'ADMIN';
  state.authLabel = auth?.label || '';
  const canSeeValuation = state.authRole === 'ADMIN' && (!auth?.deptRole || auth.deptRole === 'ADMIN') && auth?.isAdminValuation !== false;
  document.body.classList.toggle('nc-hide-valuation', !canSeeValuation);
  const valFilterGroup = document.getElementById('magValuationFilter')?.closest('.mag-filter-group');
  if (valFilterGroup) valFilterGroup.classList.toggle('hidden', !canSeeValuation);
  const topSel = document.getElementById('agentViewSelect');
  const toolbarSel = document.getElementById('agentFilter');
  const logoutBtn = document.getElementById('logoutPinBtn');

  if (state.authRole === 'AGENT' && auth?.user) {
    state.currentUser = auth.user;
    state.selectedAgent = auth.user;
    for (const sel of [topSel, toolbarSel]) {
      if (!sel) continue;
      if (!Array.from(sel.options).some(o => o.value === auth.user)) {
        const opt = document.createElement('option');
        opt.value = auth.user;
        opt.textContent = `Agente: ${auth.user}`;
        sel.appendChild(opt);
      }
      sel.value = auth.user;
      sel.disabled = true;
    }
    if (logoutBtn) logoutBtn.textContent = `🔒 ${auth.user} (Cambia PIN)`;
  } else {
    state.currentUser = 'ADMIN';
    state.selectedAgent = 'ALL';
    if (topSel) {
      topSel.disabled = false;
      topSel.value = 'ADMIN';
    }
    if (toolbarSel) {
      toolbarSel.disabled = false;
      toolbarSel.value = 'ALL';
    }
    if (logoutBtn) logoutBtn.textContent = '🔒 Cambia PIN';
  }
}

async function verifyPinOnServer(pin) {
  const cleanPin = String(pin ?? '').trim();
  if (!cleanPin) return { ok: false, error: 'Inserisci il codice PIN.' };
  try {
    const res = await fetch('/api/nc/auth/verify-pin', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: cleanPin })
    });
    if (res.status === 404) {
      return { ok: false, error: 'Backend di autenticazione non disponibile.' };
    }
    const data = await res.json();
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error || 'Codice PIN non valido.' };
    }
    return data;
  } catch (_) {
    return { ok: false, error: 'Impossibile verificare il PIN al momento.' };
  }
}

async function apiFetch(url, options = {}) {
  const targetUrl = String(url).startsWith('/api/') && !String(url).startsWith('/api/nc/')
    ? '/api/nc/' + String(url).slice('/api/'.length)
    : url;
  const headers = new Headers(options.headers || {});
  if (state.authPin && state.authPin !== 'HUB_SESSION') {
    headers.set('X-Cruscotto-Pin', state.authPin);
  }
  const res = await fetch(targetUrl, { ...options, headers, credentials: 'same-origin' });
  if (res.status === 401 && !String(targetUrl).includes('/api/nc/auth/verify-pin')) {
    clearStoredPin();
    state.authPin = '';
    openPinModal('Sessione non autorizzata o PIN errato. Inserisci il codice PIN.');
  }
  return res;
}

async function submitPinLogin(e) {
  if (e) e.preventDefault();
  const inp = document.getElementById('pinInput');
  const remCb = document.getElementById('pinRememberCb');
  const btn = document.getElementById('pinSubmitBtn');
  const errEl = document.getElementById('pinErrorMsg');
  const pin = inp ? inp.value.trim() : '';

  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Verifica...';
  }
  try {
    const auth = await verifyPinOnServer(pin);
    if (!auth.ok) {
      openPinModal(auth.error || 'Codice PIN non valido.');
      return;
    }
    state.authPin = pin;
    saveStoredPin(pin, Boolean(remCb?.checked));
    applyAuthIdentity(auth);
    resetToDefaultActiveView();
    closePinModal();
    await loadInitialData();
    renderAll();
    if (state.hubView === 'in_magazzino_em') {
      checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
    }
    showToast(`Accesso effettuato: ${auth.label}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔓 Entra nel Cruscotto';
    }
  }
}

function loadDemoState() {
  try {
    const raw = localStorage.getItem(DEMO_STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (Array.isArray(p.commesse) && Array.isArray(p.giobbyDocs)) {
        state.commesse = p.commesse;
        state.giobbyDocs = p.giobbyDocs;
        state.memos = p.memos || clone(INITIAL_MEMOS);
        state.auditLog = p.auditLog || [];
        state.warehouseValuations = p.warehouseValuations && typeof p.warehouseValuations === 'object' ? p.warehouseValuations : {};
        state.warehouseExclusions = p.warehouseExclusions && typeof p.warehouseExclusions === 'object' ? p.warehouseExclusions : {};
        return;
      }
    }
  } catch (_) {}
  resetDemoState(false);
}

function saveDemoState() {
  try {
    localStorage.setItem(
      DEMO_STORAGE_KEY,
      JSON.stringify({
        commesse: state.commesse,
        giobbyDocs: state.giobbyDocs,
        memos: state.memos,
        auditLog: state.auditLog,
        warehouseValuations: state.warehouseValuations || {}
      })
    );
  } catch (_) {}
}

function resetDemoState(notify = true) {
  state.commesse = clone(INITIAL_COMMESSE);
  state.giobbyDocs = clone(INITIAL_GIOBBY_DOCS);
  state.memos = clone(INITIAL_MEMOS);
  state.auditLog = [{ at: '07:20', user: 'Sistema (Demo)', action: 'Inizializzazione dati dimostrativi Fase C' }];
  state.warehouseValuations = {};
  state.selectedQueueId = null;
  state.selectedDocIdsToLink.clear();
  saveDemoState();
  if (notify) {
    showToast('Dati dimostrativi ripristinati.');
    renderAll();
  }
}

// ---------------- Helpers ----------------
const getDoc = docId => state.giobbyDocs.find(d => d.id === docId || String(d.giobby_id) === String(docId)) || null;

function extractDocCommessaCodes(doc) {
  if (!doc) return [];
  const codes = new Set();
  const searchTexts = [
    doc.reference,
    doc.dest_company,
    doc.dest_address,
    doc.contact_name
  ].filter(Boolean);

  for (const text of searchTexts) {
    const sedeMatches = String(text).matchAll(/\b(?:BO|RM|FC|RN)[-_ ]([A-Z0-9]{4})\b/gi);
    for (const sm of sedeMatches) codes.add(sm[1].toUpperCase());

    const tokens = String(text).toUpperCase().split(/[^A-Z0-9]+/);
    for (const t of tokens) {
      if (!t || t.length !== 4) continue;
      if (/^(?=.*[0-9])(?=.*[A-Z])[A-Z0-9]{4}$/.test(t)) {
        codes.add(t);
      }
    }
  }

  if (Array.isArray(doc.rows)) {
    for (const r of doc.rows) {
      const rDesc = String(r.description || '').toUpperCase();
      const rTokens = rDesc.split(/[^A-Z0-9]+/);
      for (const t of rTokens) {
        if (!t || t.length !== 4) continue;
        if (/^(?=.*[0-9])(?=.*[A-Z])[A-Z0-9]{4}$/.test(t)) {
          codes.add(t);
        }
      }
    }
  }
  return Array.from(codes);
}

function isDocCommessaDifferent(commessa, docOrSugg) {
  if (!commessa || !commessa.quote_code || !docOrSugg) return false;
  const cCode = String(commessa.quote_code).trim().toUpperCase();
  const doc = docOrSugg.doc_id ? (getDoc(docOrSugg.doc_id) || docOrSugg) : docOrSugg;
  const docCodes = extractDocCommessaCodes(doc);
  if (docCodes.length === 0) return false;
  return !docCodes.includes(cCode);
}

function getCommessaDocs(commessa, type = null) {
  return (commessa.docs || [])
    .map(link => {
      let doc = getDoc(link.doc_id);
      if (!doc && link.doc_id && link.doc_id.startsWith('DOC-FTV-')) {
        const rawId = link.doc_id.replace(/^DOC-FTV-/, '');
        doc = state.giobbyDocs.find(d => d.doc_type === 'FTV' && (String(d.doc_number) === rawId || String(d.giobby_id) === rawId)) || null;
      }
      return { ...link, doc };
    })
    .filter(item => item.doc && (!type || item.doc.doc_type === type));
}

export function hasCommessaIntsalFtv(commessa) {
  if (!commessa) return false;
  return getCommessaDocs(commessa, 'FTV').some(it => it.doc && it.doc.has_intsal);
}

export function getCommessaSuppliers(c) {
  if (!c) return [];
  const sups = new Set();
  const ofDocs = getCommessaDocs(c, 'OF');
  for (const { doc } of ofDocs) {
    if (doc?.contact_name && doc.contact_name !== '—' && doc.contact_name.trim()) {
      sups.add(doc.contact_name.trim());
    }
  }
  const emDocs = getCommessaDocs(c, 'EM');
  for (const { doc } of emDocs) {
    if (doc?.contact_name && doc.contact_name !== '—' && doc.contact_name.trim()) {
      sups.add(doc.contact_name.trim());
    }
  }
  for (const m of (c.materials || [])) {
    if (m.supplier_name && m.supplier_name.trim() && m.supplier_name !== '—') {
      sups.add(m.supplier_name.trim());
    }
  }
  return Array.from(sups);
}

export function hasCommessaSupplier(c, supplierKey) {
  if (!supplierKey || supplierKey === 'ALL') return true;
  const list = getCommessaSuppliers(c);
  const target = String(supplierKey).trim().toUpperCase();
  return list.some(s => s.trim().toUpperCase() === target);
}

function getAllKnownSuppliers() {
  const supMap = new Map();
  const addSup = name => {
    const clean = String(name || '').trim();
    if (!clean || clean === '—') return;
    const upper = clean.toUpperCase();
    if (!supMap.has(upper)) supMap.set(upper, clean);
  };
  for (const d of state.giobbyDocs || []) {
    if (d.doc_type === 'OF' || d.doc_type === 'EM') addSup(d.contact_name);
  }
  for (const c of state.commesse || []) {
    for (const m of c.materials || []) addSup(m.supplier_name);
  }
  if (Array.isArray(state.giobbyVendors)) {
    for (const v of state.giobbyVendors) addSup(v.name || v.companyName || v.ragioneSociale);
  }
  return Array.from(supMap.values()).sort((a, b) => a.localeCompare(b, 'it', { sensitivity: 'base' }));
}

function formatDateIt(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return d && m && y ? `${d}/${m}/${y}` : iso;
}

function daysDiff(dateStrA, dateStrB) {
  const a = new Date(dateStrA + 'T00:00:00');
  const b = new Date(dateStrB + 'T00:00:00');
  return Math.round((a - b) / 86400000);
}

function resolveOfEmInfo(ofDoc, emDocs) {
  const ofSupp = (ofDoc.contact_name || '').toLowerCase().trim();
  const ofNum = String(ofDoc.doc_number || '').trim();
  const matchedEm =
    emDocs.find(e => {
      const doc = e.doc || e;
      return ofNum && (doc.rows || []).some(r => (r.description || '').includes(`ODA N. ${ofNum}`));
    }) ||
    emDocs.find(e => {
      const doc = e.doc || e;
      const emSupp = (doc.contact_name || '').toLowerCase().trim();
      return ofSupp && emSupp && (ofSupp === emSupp || ofSupp.includes(emSupp) || emSupp.includes(ofSupp));
    }) ||
    null;

  const matchedEmDoc = matchedEm ? (matchedEm.doc || matchedEm) : null;
  const emDate = ofDoc.actual_receipt_date || matchedEmDoc?.actual_receipt_date || matchedEmDoc?.doc_date || null;
  const received = Boolean(emDate || ofDoc.doc_status === 'GOOD_RECEIVED');
  const delayed = !received && Boolean(ofDoc.expected_date && ofDoc.expected_date < TODAY_STR);
  return { matchedEm: matchedEmDoc, emDate, received, delayed };
}

function isSupplierDelayed(ofDoc, commessa = null) {
  if (!ofDoc || ofDoc.actual_receipt_date || ofDoc.doc_status === 'GOOD_RECEIVED') return false;
  if (!ofDoc.expected_date || ofDoc.expected_date >= TODAY_STR) return false;

  if (commessa) {
    const ofDocs = getCommessaDocs(commessa, 'OF');
    if (commessa.no_of_needed && ofDocs.length === 0) return false;
    const emDocs = getCommessaDocs(commessa, 'EM');
    const { received } = resolveOfEmInfo(ofDoc, emDocs);
    if (received) return false;

    const mats = (commessa.materials || []).filter(m => !m.is_excluded && m.linked_of_id === ofDoc.id);
    if (mats.length > 0 && mats.every(m => m.is_ready || m.linked_em_id || m.receipt_status === 'pronto')) {
      return false;
    }
  }

  return true;
}

export function isCommessaInHistory(commessa) {
  if (!commessa) return false;
  return commessa.operational_status === 'history' || commessa.manual_operational_status === 'history' || hasCommessaIntsalFtv(commessa);
}

function hasCommessaDelayedSupplier(commessa) {
  if (!commessa || isCommessaInHistory(commessa)) return false;
  const ofDocs = getCommessaDocs(commessa, 'OF');
  if (commessa.no_of_needed && ofDocs.length === 0) return false;
  if (ofDocs.length === 0) return false;
  return ofDocs.some(({ doc }) => isSupplierDelayed(doc, commessa));
}

function hasCommessaOfWithoutEm(commessa) {
  if (!commessa || isCommessaInHistory(commessa)) return false;
  const ofDocs = getCommessaDocs(commessa, 'OF');
  if (commessa.no_of_needed && ofDocs.length === 0) return false;
  if (ofDocs.length === 0) return false;
  const emDocs = getCommessaDocs(commessa, 'EM');

  return ofDocs.some(({ doc }) => {
    const { received } = resolveOfEmInfo(doc, emDocs);
    if (received) return false;
    const mats = (commessa.materials || []).filter(m => !m.is_excluded && m.linked_of_id === doc.id);
    if (mats.length > 0 && mats.every(m => m.is_ready || m.linked_em_id || m.receipt_status === 'pronto')) {
      return false;
    }
    return true;
  });
}

function recomputePurchaseType(c) {
  const active = (c?.materials || []).filter(m => !m.is_excluded);
  if (active.length === 0) return;
  const whCount = active.filter(m => m.source_type === 'warehouse').length;
  if (whCount === active.length) c.purchase_type = 'warehouse';
  else if (whCount > 0) c.purchase_type = 'mixed';
  else c.purchase_type = 'external';
}

function getEffectiveMaterialStatus(m) {
  if (m.is_ready) return 'pronto';
  if (m.physical_verified) return 'verificato_fisico';
  if (m.needs_verification) return 'da_verificare';
  if (m.linked_em_id || m.receipt_status === 'ricevuto_doc') return 'ricevuto_doc';
  if (m.source_type === 'to_order' || m.receipt_status === 'da_ordinare') return 'da_ordinare';
  if (m.receipt_status === 'in_ritardo') return 'in_ritardo';
  if (m.receipt_status === 'in_attesa') return 'in_attesa';
  if (m.linked_of_id) return 'ordinato';
  return 'in_attesa';
}

function getMaterialDiscrepancies(m, commessa = null) {
  const issues = [];
  if (m.is_excluded) return issues;
  if (m.is_ready || m.receipt_status === 'pronto') return issues;
  if (commessa?.purchase_type === 'warehouse') return issues;
  const commessaOfs = commessa ? getCommessaDocs(commessa, 'OF') : [];
  if (commessa?.no_of_needed && commessaOfs.length === 0) return issues;
  if (m.source_type === 'purchase') {
    if (!m.linked_of_id) issues.push('Manca OF collegato');
    if (m.qty_oc && m.qty_of !== null && m.qty_of < m.qty_oc) {
      issues.push(`Q.tà OF (${m.qty_of}) < OC (${m.qty_oc})`);
    }
    if (m.linked_em_id && m.qty_em !== null && m.qty_of && m.qty_em < m.qty_of) {
      issues.push(`EM parziale (${m.qty_em}/${m.qty_of} ${m.uom || ''})`);
    }
  }
  if (m.source_type === 'to_order') {
    issues.push('Materiale da ordinare');
  }
  return issues;
}

const MATERIAL_STOP_WORDS = new Set([
  'di','a','da','in','con','su','per','tra','fra','il','lo','la','i','gli','le','un','uno','una','e','o',
  'del','della','dello','dei','degli','delle','al','allo','alla','ai','agli','alle','dal','dallo','dalla',
  'dai','dagli','dalle','nel','nello','nella','nei','negli','nelle','sul','sullo','sulla','sui','sugli','sulle',
  'col','coi','mt','ml','mq','nr','pz','cm','mm','kg','cod','n','no','rif','riferimento','odv','oda','del','spett','mod'
]);

const DOMAIN_GROUPS_FOR_MATCH = {
  toro: ['toro', 'gradino', 'pedata', 'sottogrado'],
  profilo: ['profilo', 'angolare', 'scivolo', 'prof', 'giunto', 'soglia', 'paraspigolo', 'terminale', 'bandini'],
  battiscopa: ['battiscopa', 'batt', 'btsm', 'battisc', 'zoccolino'],
  spc: ['spc', 'grit', 'lvt', 'materassino'],
  parquet: ['parquet', 'parq', 'plank', 'miniplank', 'rovere', 'teak', 'garapa', 'ipe', 'spina', 'doussie', 'iroko', 'noce', 'larice', 'faggio', 'olmo'],
  colla: ['colla', 'adesivo', 'adesivi', 'bicomponente', 'silanica'],
  primer: ['primer', 'promotore', 'barriera', 'nylon', 'polietilene', 'rasafuga']
};

function getPrimaryMaterialCategory(text) {
  const t = String(text || '').toLowerCase().replace(/[^a-z0-9]/g, ' ');
  if (DOMAIN_GROUPS_FOR_MATCH.toro.some(w => t.includes(w))) return 'toro';
  if (DOMAIN_GROUPS_FOR_MATCH.profilo.some(w => t.includes(w))) return 'profilo';
  if (DOMAIN_GROUPS_FOR_MATCH.battiscopa.some(w => t.includes(w))) return 'battiscopa';
  if (DOMAIN_GROUPS_FOR_MATCH.colla.some(w => t.includes(w))) return 'colla';
  if (DOMAIN_GROUPS_FOR_MATCH.primer.some(w => t.includes(w))) return 'primer';
  if (DOMAIN_GROUPS_FOR_MATCH.spc.some(w => t.includes(w))) return 'spc';
  if (DOMAIN_GROUPS_FOR_MATCH.parquet.some(w => t.includes(w))) return 'parquet';
  return 'other';
}

function isPureServiceOrNoteLine(desc, code, qty) {
  const d = String(desc || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
  if (!d) return true;
  if (qty === null || qty === undefined || qty <= 0) return true;
  if (/^(sconto|extrasconto|storno|acconto|caparra|nota|riferimento|cila|saldo)\b/i.test(d)) return true;
  if (/^(posa|installazione|montaggio|smontaggio|demolizione|ripristino|levigatura|lamatura|verniciatura|oliatura|pulizia|graffiatura|rifilo|trasporto|facchinaggio|mano d opera|manodopera|taglio|scarico|sopralluogo)\b/i.test(d)) {
    if (!d.includes('fornitura')) return true;
  }
  return false;
}

function extractMaterialKeywords(text) {
  return String(text || '').toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(w => w.length >= 3 && !MATERIAL_STOP_WORDS.has(w) && isNaN(w));
}

function matchMaterialToDocRow(mat, row) {
  if (!row) return null;
  const rowDesc = String(row.description || '');
  const rowCode = String(row.code || row.item_code || '');
  if (!rowDesc && !rowCode) return null;

  if (/^riferimento a od[va]/i.test(rowDesc.trim())) return null;

  const matDesc = String(mat.description || '');
  const matCode = String(mat.item_code || '').trim().toUpperCase();
  const rCode = rowCode.trim().toUpperCase();

  if (isPureServiceOrNoteLine(matDesc, matCode, mat.qty_oc)) {
    return null;
  }

  // 1. Corrispondenza codice articolo esatto
  if (matCode && rCode && matCode === rCode && !matCode.startsWith('00000000')) {
    return { score: 100, reason: 'code_exact', row };
  }

  // 2. Corrispondenza codice articolo come sottostringa (min 5 caratteri)
  if (matCode && matCode.length >= 5 && !matCode.startsWith('00000000')) {
    if (rCode.includes(matCode) || rowDesc.toUpperCase().includes(matCode)) {
      return { score: 90, reason: 'code_substring', row };
    }
  }

  const matCat = getPrimaryMaterialCategory(`${matDesc} ${matCode}`);
  const rowCat = getPrimaryMaterialCategory(`${rowDesc} ${rowCode}`);

  // Categorie merceologiche incompatibili
  if (matCat !== 'other' && rowCat !== 'other' && matCat !== rowCat) {
    return null;
  }

  const matKw = extractMaterialKeywords(`${matDesc} ${matCode}`);
  const rowKw = extractMaterialKeywords(`${rowDesc} ${rowCode}`);
  if (matKw.length === 0 || rowKw.length === 0) return null;

  const rowKwSet = new Set(rowKw);
  const common = matKw.filter(k => rowKwSet.has(k));

  let qtyMatch = false;
  if (mat.qty_oc && row.qty) {
    const ratio = Math.max(mat.qty_oc, row.qty) / (Math.min(mat.qty_oc, row.qty) || 1);
    if (ratio <= 1.4) {
      qtyMatch = true;
    }
  }

  if (matCat !== 'other' && matCat === rowCat) {
    return { score: 85, reason: `category_${matCat}`, common, row };
  }

  if (common.length >= 2) {
    return { score: 80, reason: 'common_keywords_2plus', common, row };
  }

  if (common.length === 1 && common[0].length >= 5 && qtyMatch) {
    return { score: 70, reason: 'common_keyword_with_qty', common, row };
  }

  return null;
}

function syncCommessaMaterialsWithDocs(c) {
  if (!c || !Array.isArray(c.materials) || c.materials.length === 0) return;
  if (c.no_of_needed) return;
  const ocDocs = getCommessaDocs(c, 'OC').map(x => x.doc);
  const ofDocs = getCommessaDocs(c, 'OF').map(x => x.doc);
  const emDocs = getCommessaDocs(c, 'EM').map(x => x.doc);

  // 1. Allinea le quantità vendute con l'Ordine Cliente (OC) di Giobby (quantità reale comprensiva di sfrido, colla e arrotondamenti)
  if (ocDocs.length > 0) {
    for (const m of c.materials) {
      if (m.is_excluded) continue;
      let bestOcRow = null;
      let bestScore = 0;
      for (const o of ocDocs) {
        for (const r of o.rows || []) {
          if (!r.qty || Number(r.qty) <= 0) continue;
          if (isPureServiceOrNoteLine(r.description, r.code, r.qty)) continue;
          const match = matchMaterialToDocRow(m, r);
          if (match) {
            let score = match.score;
            const commonCount = (match.common || []).length;
            score += commonCount * 25;
            const mUom = (m.uom || '').toLowerCase();
            const rUm = (r.um || '').toLowerCase();
            if (mUom && rUm && mUom === rUm) score += 30;
            if (score > bestScore) {
              bestScore = score;
              bestOcRow = r;
            }
          }
        }
      }
      if (bestOcRow && Number(bestOcRow.qty) > 0) {
        if (!m.qty_genesy && m.qty_oc && m.qty_oc !== Number(bestOcRow.qty)) {
          m.qty_genesy = m.qty_oc;
        }
        m.qty_oc = Number(bestOcRow.qty);
        if (bestOcRow.um) m.uom = String(bestOcRow.um).trim().toUpperCase();
        if (bestOcRow.code && !m.item_code) m.item_code = bestOcRow.code;
      }
    }
  }

  const activeOfSet = new Set(ofDocs.map(d => d.id));
  const activeEmSet = new Set(emDocs.map(d => d.id));

  // Pulisci subito materiali collegati a OF o EM non più attivi sulla commessa
  for (const m of c.materials) {
    if (m.linked_of_id && !activeOfSet.has(m.linked_of_id)) {
      m.linked_of_id = null;
      m.qty_of = null;
      m.receipt_status = m.source_type === 'warehouse' ? 'pronto' : 'da_ordinare';
    }
    if (m.linked_em_id && !activeEmSet.has(m.linked_em_id)) {
      m.linked_em_id = null;
      m.qty_em = null;
      m.is_ready = false;
    }
  }

  if (ofDocs.length === 0 && emDocs.length === 0) return;

  for (const m of c.materials) {
    if (m.is_excluded) continue;
    if (m.source_type === 'warehouse') continue;

    // Se il materiale è stato associato manualmente a un OF valido della commessa, preservalo
    if (m.manual_linked_of_id && activeOfSet.has(m.manual_linked_of_id)) {
      m.source_type = 'purchase';
      m.linked_of_id = m.manual_linked_of_id;
      if (!m.qty_of) m.qty_of = m.qty_oc || null;
      if (!m.receipt_status || m.receipt_status === 'da_ordinare') {
        m.receipt_status = 'ordinato';
      }
      continue;
    }

    // Cerca se esiste un OF con una riga corrispondente a questo materiale
    let matchedOf = null;
    let matchedOfRow = null;

    for (const o of ofDocs) {
      if (Array.isArray(o.rows) && o.rows.length > 0) {
        for (const r of o.rows) {
          const match = matchMaterialToDocRow(m, r);
          if (match) {
            matchedOf = o;
            matchedOfRow = r;
            break;
          }
        }
      }
      if (matchedOf) break;
    }

    // Se nessun OF contiene l'articolo nelle sue righe, rimane da ordinare
    if (!matchedOf) {
      m.linked_of_id = null;
      m.qty_of = null;
      m.linked_em_id = null;
      m.qty_em = null;
      m.is_ready = false;
      m.physical_verified = false;
      m.source_type = 'to_order';
      m.receipt_status = 'da_ordinare';
      continue;
    }

    // Materiale effettivamente ordinato nell'OF trovato
    m.source_type = 'purchase';
    m.linked_of_id = matchedOf.id;
    m.qty_of = (matchedOfRow && matchedOfRow.qty) ? Number(matchedOfRow.qty) : (m.qty_oc || null);

    // Cerca se esiste un'EM corrispondente per questo specifico materiale
    let matchedEm = null;
    let matchedEmRow = null;

    for (const e of emDocs) {
      if (Array.isArray(e.rows) && e.rows.length > 0) {
        for (const er of e.rows) {
          const match = matchMaterialToDocRow(m, er);
          if (match) {
            matchedEm = e;
            matchedEmRow = er;
            break;
          }
        }
      } else {
        // EM senza righe di dettaglio: valida solo se proviene dallo stesso fornitore dell'OF associato
        const ofSupp = (matchedOf.contact_name || '').toLowerCase();
        const emSupp = (e.contact_name || '').toLowerCase();
        if (ofSupp && emSupp && (ofSupp === emSupp || ofSupp.includes(emSupp) || emSupp.includes(ofSupp))) {
          matchedEm = e;
        }
      }
      if (matchedEm) break;
    }

    const ofIsGoodReceived = matchedOf.doc_status === 'GOOD_RECEIVED' || Boolean(matchedOf.actual_receipt_date);

    if (matchedEm || ofIsGoodReceived) {
      m.linked_em_id = matchedEm ? matchedEm.id : null;
      m.qty_em = (matchedEmRow && matchedEmRow.qty) ? Number(matchedEmRow.qty) : (m.qty_of ?? m.qty_oc);
      m.is_ready = true;
      m.physical_verified = true;
      m.receipt_status = 'pronto';
    } else {
      m.linked_em_id = null;
      m.qty_em = null;
      const isDelayed = matchedOf.expected_date && String(matchedOf.expected_date).slice(0, 10) < TODAY_STR;
      m.receipt_status = isDelayed ? 'in_ritardo' : 'in_attesa';
      m.is_ready = false;
    }
  }
}
const syncCommessaMaterialsWithEm = syncCommessaMaterialsWithDocs;

// Lavorazioni di laboratorio/falegnameria prima della spedizione (escluse graffiatura e primer che si fanno al momento della posa)
const LAB_WORKING_CODES = new Set(['colore_campione', 'scala', 'tori', 'lamelle_scivoli', 'altro_definire']);

export function hasPendingBattiscopaOrder(c) {
  if (!c || isCommessaInHistory(c)) return false;
  const isBattMat = m => !m.is_excluded && /battiscop|\bbatt\b/i.test(m.description || '');
  // Un materiale battiscopa è "gestito" se ha già un OF collegato (ordinato, anche se in ritardo) o è pronto/arrivato
  const isHandled = m => Boolean(m.linked_of_id || m.manual_linked_of_id || m.linked_em_id || m.is_ready || m.receipt_status === 'pronto');
  const battMats = (c.materials || []).filter(isBattMat);
  const hasBattWorking = (c.workings || []).some(
    w => (w.code === 'battiscopa_ord' || w.code === 'battiscopa_definire') && w.is_required && w.status !== 'completed'
  );
  if (hasBattWorking) {
    // Il flag lavorazione non basta se tutto il battiscopa risulta già ordinato su Giobby
    if (battMats.length > 0 && battMats.every(isHandled)) return false;
    return true;
  }
  return battMats.some(m => (m.source_type === 'to_order' || m.source_type === 'purchase') && !isHandled(m));
}

export function hasCommessaOpenLabWorkings(c) {
  if (!c || isCommessaInHistory(c)) return false;
  return (c.workings || []).some(
    w => LAB_WORKING_CODES.has(w.code) && w.is_required && w.status !== 'completed'
  );
}

function isCommessaBlockedByMaterials(c) {
  if (!c || isCommessaInHistory(c)) return false;
  if (computeCompletionPct(c) === 100) return false;

  // Se c'è battiscopa commerciale da ordinare o definire senza OF, è prioritariamente "Da ordinare"!
  if (hasPendingBattiscopaOrder(c)) return true;

  const ofDocs = getCommessaDocs(c, 'OF');
  const hasOf = ofDocs.length > 0;
  const hasOpenLab = hasCommessaOpenLabWorkings(c);
  const matsReady = areCommessaMaterialsReady(c);

  // Materiali pronti con sole lavorazioni interne aperte: NON è "Da ordinare" (resta visibile come "Da lavorare")
  if (hasOpenLab && matsReady) return false;

  // Se la commessa ha già almeno un OF associato:
  // l'ordine al fornitore è già stato fatto! Non manca di OF.
  // Il suo stato di avanzamento è monitorato esclusivamente in "OF senza EM".
  if (hasOf) return false;

  // Se l'utente ha esplicitamente contrassegnato "Non serve OF" o la merce proviene solo da magazzino
  if (c.no_of_needed) return false;
  if (c.purchase_type === 'warehouse') return false;

  if (matsReady) return false;

  return (c.materials || []).some(
    m => !m.is_excluded && !m.is_ready && m.receipt_status !== 'pronto' && m.source_type !== 'warehouse'
  );
}

function isCommessaAtRisk(c) {
  if (!c || isCommessaInHistory(c)) return false;
  if (computeCompletionPct(c) === 100) return false;
  return Boolean(c.deadline_date && daysDiff(c.deadline_date, TODAY_STR) <= 3);
}

function areCommessaMaterialsReady(c) {
  const ofDocs = getCommessaDocs(c, 'OF');
  if (c.no_of_needed && ofDocs.length === 0) return true;
  if (hasPendingBattiscopaOrder(c)) return false;
  if (c.purchase_type === 'warehouse') return true;
  const activeMaterials = (c.materials || []).filter(m => !m.is_excluded);
  return activeMaterials.length > 0
    ? activeMaterials.every(m => m.is_ready || m.receipt_status === 'pronto')
    : Boolean(c.materials_verified_none);
}

function hasPendingWorkings(c) {
  if (!c || isCommessaInHistory(c)) return false;
  // Solo lavorazioni di falegnameria/laboratorio (non ordini commerciali di battiscopa da ordinare)
  const hasOpenLabWorkings = (c.workings || []).some(
    w => LAB_WORKING_CODES.has(w.code) && w.is_required && w.status !== 'completed'
  );
  return hasOpenLabWorkings && areCommessaMaterialsReady(c);
}

export function getCommessaDocDiscrepancies(c, commesseList = state.commesse, docsList = state.giobbyDocs) {
  if (!c || !Array.isArray(c.docs)) return [];
  const discrepancies = [];
  const cCode = String(c.quote_code || '').trim().toUpperCase();
  const cTokens = (c.client_name || '').toLowerCase().split(/\s+/).filter(t => t.length > 2);
  const cAliases = (c.client_aliases || []).map(a => String(a).toLowerCase());

  const docsMap = docsList instanceof Map ? docsList : new Map((docsList || []).map(d => [d.id, d]));

  const otherClients = [];
  if (Array.isArray(commesseList)) {
    for (const other of commesseList) {
      if (!other || other.id === c.id) continue;
      const oCode = String(other.quote_code || '').trim().toUpperCase();
      const oTokens = (other.client_name || '').toLowerCase().split(/\s+/).filter(t => t.length > 2);
      if (oTokens.length >= 2 || (oTokens.length === 1 && oTokens[0].length >= 5)) {
        otherClients.push({ id: other.id, code: oCode, name: other.client_name, tokens: oTokens });
      }
    }
  }

  for (const link of c.docs) {
    if (link.link_status === 'rejected') continue;
    const doc = docsMap.get(link.doc_id);
    if (!doc) continue;
    if (doc.doc_type !== 'OF' && doc.doc_type !== 'EM' && doc.doc_type !== 'DDT') continue;

    const ref = String(doc.reference || '').trim();
    const refLower = ref.toLowerCase();

    const foreignClientsFound = new Set();
    const foreignCodesFound = new Set();

    // 1. Controlla codici commessa estranei nel riferimento del documento
    const tokens = ref.toUpperCase().split(/[^A-Z0-9]+/);
    for (const t of tokens) {
      if (t.length === 4 && /^(?=.*[0-9])(?=.*[A-Z])[A-Z0-9]{4}$/.test(t) && t !== cCode) {
        const foundOther = otherClients.find(o => o.code === t);
        if (foundOther) {
          foreignCodesFound.add(t);
          foreignClientsFound.add(`${foundOther.name} (${t})`);
        }
      }
    }

    // 2. Controlla nomi clienti estranei nel riferimento del documento
    for (const other of otherClients) {
      if (other.tokens.length >= 2 && other.tokens.every(tok => refLower.includes(tok))) {
        foreignClientsFound.add(`${other.name}${other.code ? ' (' + other.code + ')' : ''}`);
      }
    }

    // 3. Controlla righe documento con intestazione nominativa a un altro cliente
    const foreignRows = [];
    if (Array.isArray(doc.rows)) {
      doc.rows.forEach((r, rIdx) => {
        if (!r) return;
        const rDesc = String(r.description || '').trim();
        const rCode = String(r.code || r.item_code || '').trim();
        if ((!r.qty || Number(r.qty) === 0) && rDesc.toLowerCase().startsWith('riferimento a')) return;
        const rowText = `${rCode} ${rDesc}`.toLowerCase();
        if (!rowText) return;

        const matchesCurrent = cTokens.some(t => rowText.includes(t)) || cAliases.some(a => rowText.includes(a)) || (cCode && rowText.includes(cCode.toLowerCase()));
        if (matchesCurrent) return;

        for (const other of otherClients) {
          const matchTokens = other.tokens.length >= 2 && other.tokens.every(t => rowText.includes(t));
          const matchCode = Boolean(other.code && other.code.length === 4 && rowText.includes(other.code.toLowerCase()));
          if (matchTokens || matchCode) {
            foreignRows.push({
              rowIdx: rIdx,
              code: rCode,
              description: rDesc,
              qty: r.qty,
              foreignClient: other.name,
              foreignCode: other.code
            });
            foreignClientsFound.add(`${other.name}${other.code ? ' (' + other.code + ')' : ''}`);
            break;
          }
        }
      });
    }

    if (foreignCodesFound.size > 0 || foreignClientsFound.size > 0 || foreignRows.length > 0) {
      discrepancies.push({
        docId: doc.id,
        docType: doc.doc_type,
        docNumber: doc.doc_number,
        reference: ref,
        otherCodes: Array.from(foreignCodesFound),
        otherClients: Array.from(foreignClientsFound),
        foreignRows,
        details: Array.from(foreignClientsFound).join(', ')
      });
    }
  }

  return discrepancies;
}

function hasCommessaAlerts(c) {
  const hasOpNote = Boolean(c.operational_notes && c.operational_notes.trim().length > 0);
  const hasOpenRem = (c.reminders || []).some(r => !r.done);
  const hasDiscrepancy = getCommessaDocDiscrepancies(c).length > 0;
  return hasOpNote || hasOpenRem || hasDiscrepancy;
}

export function isCommessaNew(c) {
  return Boolean(c && c.is_new);
}

export function isRipristinoCommessa(c) {
  const text = [
    c.quote_code,
    c.client_name,
    c.genesy_notes,
    c.operational_notes,
    c.queue_reason,
    ...(c.materials || []).map(m => `${m.description || ''} ${m.item_code || ''}`),
    ...(c.workings || []).map(w => w.code || '')
  ].join(' ').toLowerCase();

  return /(?:ripristin|rilevigat|levigat|lamatur|carteggiat|riarrotat|restauro\s*parquet|trattamento\s*di\s*rigenerazion)/i.test(text);
}

export function isDeckingCommessa(c) {
  const text = [
    c.quote_code,
    c.client_name,
    c.genesy_notes,
    c.operational_notes,
    c.queue_reason,
    ...(c.materials || []).map(m => `${m.description || ''} ${m.item_code || ''}`),
    ...(c.workings || []).map(w => w.code || '')
  ].join(' ').toLowerCase();

  return /\bdeck/i.test(text);
}

export function isWpcCommessa(c) {
  const docTexts = (c.docs || []).map(l => {
    const d = getDoc(l.doc_id);
    return d ? `${d.reference || ''} ${d.contact_name || ''}` : '';
  });
  const text = [
    c.quote_code,
    c.client_name,
    c.genesy_notes,
    c.operational_notes,
    c.queue_reason,
    ...docTexts,
    ...(c.materials || []).map(m => `${m.description || ''} ${m.item_code || ''}`),
    ...(c.workings || []).map(w => w.code || '')
  ].join(' ').toLowerCase();

  return /(?:wpc|bpc|wood\s*plastic\s*composit)/i.test(text);
}

export function isCommessaInMagazzino(c, asOfDateOrOptions = null) {
  return isCommessaInMagazzinoCore(c, state.giobbyDocs, asOfDateOrOptions);
}

function getVisibleCommesse() {
  let list = state.commesse;
  const activeAgent = (state.selectedAgent && state.selectedAgent !== 'ALL')
    ? state.selectedAgent
    : (state.currentUser !== 'ADMIN' ? state.currentUser : null);

  if (activeAgent) {
    list = list.filter(c => c.agent_name === activeAgent);
  }
  if (state.selectedSede === 'ALL') {
    const activeSedi = new Set(SEDI_CONFIG.filter(s => s.is_active).map(s => s.sede_code));
    return list.filter(c => activeSedi.has(c.sede_code));
  }
  return list.filter(c => c.sede_code === state.selectedSede);
}

function isDocActivelyLinkedElsewhere(docId, excludeCommessaId = null) {
  return state.commesse.some(c => c.id !== excludeCommessaId && (c.docs || []).some(l => l.doc_id === docId));
}

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.getElementById('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function getGiobbyDocUrl(doc) {
  const baseUrl = 'https://app.giobby.com';
  if (!doc || !doc.giobby_id) return baseUrl;

  const giobbyId = encodeURIComponent(String(doc.giobby_id).trim());
  const docUrlTemplates = {
    OC: `${baseUrl}/Giobby00554/company/Order.xhtml?id=${giobbyId}&ftrID=odv_v`,
    OF: `${baseUrl}/Giobby00554/company/Order.xhtml?id=${giobbyId}&ftrID=oda_v`,
    EM: `${baseUrl}/Giobby00554/company/GoodsReceiptIssue.xhtml?iddocumenttype=&id=${giobbyId}&ftrID=g_receipt_v`,
    DDT: `${baseUrl}/Giobby00554/company/GoodsReceiptIssue.xhtml?iddocumenttype=&id=${giobbyId}&ftrID=g_issue_v`,
    FTV: `${baseUrl}/Giobby00554/company/Invoice.xhtml?iddocumenttype=10&id=${giobbyId}&ftrID=c_inv_2_v`
  };
  return docUrlTemplates[doc.doc_type] || baseUrl;
}

window.simulateGiobbyOpen = function (docId, event) {
  if (event) {
    if (event.stopPropagation) event.stopPropagation();
    if (event.preventDefault) event.preventDefault();
  }
  const doc = getDoc(docId);
  if (!doc) return;

  const typeLabels = {
    OC: 'Ordine Cliente',
    OF: 'Ordine Fornitore',
    EM: 'Entrata Merci',
    DDT: 'DDT Uscita',
    FTV: 'Fattura di Vendita'
  };
  const label = typeLabels[doc.doc_type] || doc.doc_type;

  // Copia numero documento negli appunti per ricerca rapida su Giobby Web
  if (navigator.clipboard && doc.doc_number) {
    navigator.clipboard.writeText(doc.doc_number).catch(() => {});
  }

  const targetUrl = getGiobbyDocUrl(doc);
  window.open(targetUrl, '_blank');
  showToast(`Apertura Giobby: ${label} N° ${doc.doc_number} (ID: ${doc.giobby_id}) — Numero copiato negli appunti!`);
};

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatQty(qty) {
  if (qty === null || qty === undefined || qty === '' || isNaN(qty)) return '';
  const num = Number(qty);
  if (Number.isInteger(num)) return String(num);
  return num.toLocaleString('it-IT', { maximumFractionDigits: 3 });
}

function repositionDocPopover(link) {
  const popover = document.getElementById('giobbyDocPopover');
  if (!popover || popover.classList.contains('hidden') || !link) return;

  const rect = link.getBoundingClientRect();
  const popWidth = Math.min(380, window.innerWidth - 24);
  popover.style.width = `${popWidth}px`;

  const popHeight = popover.offsetHeight || 300;
  let left = rect.left;
  let top = rect.bottom + 4;

  if (top + popHeight > window.innerHeight) {
    top = Math.max(10, rect.top - popHeight - 4);
  }
  if (left + popWidth > window.innerWidth) {
    left = Math.max(10, window.innerWidth - popWidth - 16);
  }

  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

function renderDocPopoverItems(doc, link) {
  const countBadge = document.getElementById('popoverItemsCount');
  const listEl = document.getElementById('popoverItemsList');
  if (!listEl) return;

  const renderRows = (rows, noteFallback = '') => {
    if (!rows || rows.length === 0) {
      if (countBadge) countBadge.textContent = '0 voci';
      listEl.innerHTML = `<div class="popover-items-empty">Nessuna voce articolo nel documento</div>`;
      return;
    }

    if (countBadge) {
      countBadge.textContent = `${rows.length} voc${rows.length === 1 ? 'e' : 'i'}${noteFallback ? ` (${noteFallback})` : ''}`;
    }

    listEl.innerHTML = rows.map(r => {
      const code = (r.code || r.item_code || '').trim();
      const desc = (r.description || '—').trim();
      const qty = (r.qty !== undefined && r.qty !== null) ? r.qty : (r.qty_of ?? r.qty_em ?? null);
      const um = (r.um || r.uom || '').trim();
      const isRefNote = (!qty || qty === 0) && desc.toLowerCase().startsWith('riferimento a');

      const qtyHtml = (qty !== null && qty !== undefined && qty !== '')
        ? `<div class="popover-item-qty"><strong>${formatQty(qty)}</strong>${um ? ` <small>${escapeHtml(um)}</small>` : ''}</div>`
        : `<div class="popover-item-qty" style="color:#94a3b8;">—</div>`;

      return `
        <div class="popover-item-row ${isRefNote ? 'is-note' : ''}">
          <div class="popover-item-main">
            ${code ? `<span class="popover-item-code">${escapeHtml(code)}</span>` : ''}
            <span class="popover-item-desc">${escapeHtml(desc)}</span>
          </div>
          ${qtyHtml}
        </div>
      `;
    }).join('');
  };

  // 1. Se le righe sono già presenti nel documento Giobby
  if (Array.isArray(doc.rows) && doc.rows.length > 0) {
    renderRows(doc.rows);
    return;
  }

  // 2. Fallback istantaneo: materiali della commessa
  const fallbackMaterials = [];
  for (const c of state.commesse || []) {
    for (const m of c.materials || []) {
      if (m.linked_of_id === doc.id || m.linked_em_id === doc.id) {
        fallbackMaterials.push({
          code: m.item_code,
          description: m.description,
          qty: doc.doc_type === 'OF' ? m.qty_of : m.qty_em,
          um: m.uom
        });
      }
    }
  }

  if (fallbackMaterials.length > 0) {
    renderRows(fallbackMaterials, 'da commessa');
  } else {
    if (countBadge) countBadge.textContent = '...';
    listEl.innerHTML = `<div class="popover-items-loading"><span>⏳</span> Caricamento distinta articoli...</div>`;
  }

  // 3. Chiamata on-demand al server per recuperare da Giobby API
  const requestedDocId = doc.id;
  apiFetch(`/api/giobby/doc-rows?docId=${encodeURIComponent(doc.id)}`)
    .then(r => r.json())
    .then(res => {
      if (res && res.ok && Array.isArray(res.rows) && res.rows.length > 0) {
        doc.rows = res.rows;
        const cachedDoc = (state.giobbyDocs || []).find(d => d.id === requestedDocId);
        if (cachedDoc) cachedDoc.rows = res.rows;

        const currentHover = document.querySelector('[data-doc-id]:hover');
        if (currentHover && currentHover.dataset.docId === requestedDocId) {
          renderRows(res.rows);
          repositionDocPopover(currentHover);
        }
      } else if (fallbackMaterials.length === 0) {
        renderRows([]);
      }
    })
    .catch(() => {
      if (fallbackMaterials.length === 0) renderRows([]);
    });
}

function initDocPreviewPopover() {
  const popover = document.getElementById('giobbyDocPopover');
  if (!popover) return;

  let activeTarget = null;
  let activeDocId = null;
  let hideTimeout = null;

  function cancelHide() {
    if (hideTimeout) {
      clearTimeout(hideTimeout);
      hideTimeout = null;
    }
  }

  function scheduleHide() {
    cancelHide();
    hideTimeout = setTimeout(() => {
      popover.classList.add('hidden');
      activeTarget = null;
      activeDocId = null;
    }, 280);
  }

  // Se il mouse entra nel popover, cancella il timer di chiusura e mantienilo aperto!
  popover.addEventListener('mouseenter', () => {
    cancelHide();
  });

  // Se il mouse esce dal popover, programma la chiusura se non sta tornando su un link
  popover.addEventListener('mouseleave', e => {
    if (e.relatedTarget && e.relatedTarget.closest('[data-doc-id]')) {
      return;
    }
    scheduleHide();
  });

  // Click sul footer del popover per aprire Giobby Web
  popover.addEventListener('click', e => {
    if (activeDocId && e.target.closest('#popoverFooterLink, .popover-footer')) {
      simulateGiobbyOpen(activeDocId, e);
    }
  });

  document.addEventListener('mouseover', e => {
    const link = e.target.closest('[data-doc-id]');
    if (!link) return;

    cancelHide();

    // Rimuovi o sposta title per non mostrare il tooltip nativo del browser sopra il popover
    if (link.hasAttribute('title')) {
      link.setAttribute('data-original-title', link.getAttribute('title'));
      link.removeAttribute('title');
    }

    if (link === activeTarget && !popover.classList.contains('hidden')) return;
    activeTarget = link;

    const docId = link.dataset.docId;
    activeDocId = docId;
    const doc = getDoc(docId);
    if (!doc) {
      popover.classList.add('hidden');
      return;
    }

    const badge = document.getElementById('popoverBadge');
    const badgeMap = {
      OC: 'badge-active',
      OF: 'badge-warning',
      EM: 'badge-ready',
      DDT: 'badge-history',
      FTV: 'badge-ftv'
    };
    if (badge) {
      badge.className = `badge ${badgeMap[doc.doc_type] || 'badge-history'}`;
      badge.textContent = `${doc.doc_type} ${doc.doc_number}`;
    }

    const idEl = document.getElementById('popoverGiobbyId');
    if (idEl) idEl.textContent = `ID Giobby: #${doc.giobby_id || '—'}`;

    const contactEl = document.getElementById('popoverContact');
    if (contactEl) contactEl.textContent = doc.contact_name || '—';

    const dateEl = document.getElementById('popoverDate');
    if (dateEl) dateEl.textContent = formatDateIt(doc.doc_date);

    const refRow = document.getElementById('popoverRefRow');
    const refVal = document.getElementById('popoverRef');
    if (refRow && refVal) {
      if (doc.reference) {
        refVal.textContent = doc.reference;
        refRow.classList.remove('hidden');
      } else {
        refRow.classList.add('hidden');
      }
    }

    const expRow = document.getElementById('popoverExpectedRow');
    const expVal = document.getElementById('popoverExpected');
    if (expRow && expVal) {
      if (doc.expected_date) {
        expVal.textContent = formatDateIt(doc.expected_date);
        const isDelayed = isSupplierDelayed(doc);
        expVal.className = `popover-val ${isDelayed ? 'date-red' : 'date-neutral'}`;
        expRow.classList.remove('hidden');
      } else {
        expRow.classList.add('hidden');
      }
    }

    const actRow = document.getElementById('popoverActualRow');
    const actVal = document.getElementById('popoverActual');
    if (actRow && actVal) {
      if (doc.actual_receipt_date) {
        actVal.textContent = formatDateIt(doc.actual_receipt_date);
        actRow.classList.remove('hidden');
      } else {
        actRow.classList.add('hidden');
      }
    }

    const stEl = document.getElementById('popoverStatus');
    if (stEl) {
      const statusMap = {
        B2B_SEND_STATUS: 'Inviato B2B / Confermato',
        GOOD_RECEIVED: 'Merce ricevuta (Arrivato)',
        GOOD_DELIVERY: 'Merce consegnata',
        GOOD_PARTIAL_DELIVERY: 'Consegna parziale',
        CREATED: 'Creato / In lavorazione',
        INVOICED: 'Fatturato'
      };
      stEl.textContent = statusMap[doc.doc_status] || doc.doc_status || 'In corso';
    }

    renderDocPopoverItems(doc, link);
    popover.classList.remove('hidden');
    repositionDocPopover(link);
  });

  document.addEventListener('mouseout', e => {
    const link = e.target.closest('[data-doc-id]');
    if (link) {
      // Se il mouse sta entrando nel popover, NON chiudere!
      if (e.relatedTarget && e.relatedTarget.closest('#giobbyDocPopover')) {
        cancelHide();
        return;
      }
      scheduleHide();
    }
  });

  document.addEventListener('click', e => {
    const link = e.target.closest('[data-doc-id]');
    if (!link) return;
    const docId = link.dataset.docId;
    if (docId) {
      simulateGiobbyOpen(docId, e);
    }
  });
}

function initWarehouseValuationPopover() {
  const popover = document.getElementById('magValuationPopover');
  if (!popover) return;

  let activeTarget = null;
  let hideTimeout = null;

  function cancelHide() {
    if (hideTimeout) {
      clearTimeout(hideTimeout);
      hideTimeout = null;
    }
  }

  function scheduleHide() {
    cancelHide();
    hideTimeout = setTimeout(() => {
      popover.classList.add('hidden');
      activeTarget = null;
    }, 220);
  }

  popover.addEventListener('mouseenter', cancelHide);
  popover.addEventListener('mouseleave', e => {
    if (e.relatedTarget && e.relatedTarget.closest('.js-mag-val-popover-trigger')) {
      return;
    }
    scheduleHide();
  });

  document.addEventListener('mouseover', e => {
    const trigger = e.target.closest('.js-mag-val-popover-trigger');
    if (!trigger) return;

    cancelHide();

    if (trigger === activeTarget && !popover.classList.contains('hidden')) return;
    activeTarget = trigger;

    const total = trigger.dataset.total || '—';
    const article = trigger.dataset.article || '';
    const ref = trigger.dataset.ref || '';
    const unitPrice = trigger.dataset.unitPrice || '';
    const discount = trigger.dataset.discount || '';
    const qty = trigger.dataset.qty || '';
    const invoice = trigger.dataset.invoice || '';
    const invoiceNumber = trigger.dataset.invoiceNumber || '';
    const invoiceDate = trigger.dataset.invoiceDate || '';
    const supplier = trigger.dataset.supplier || '';
    const source = trigger.dataset.source || '';

    const totalEl = document.getElementById('magValPopTotal');
    if (totalEl) totalEl.textContent = total;

    const artRow = document.getElementById('magValPopArticleRow');
    const artEl = document.getElementById('magValPopArticle');
    if (artRow && artEl) {
      if (article) {
        artEl.textContent = article;
        artRow.style.display = 'flex';
      } else {
        artRow.style.display = 'none';
      }
    }

    const refRow = document.getElementById('magValPopRefRow');
    const refEl = document.getElementById('magValPopRef');
    if (refRow && refEl) {
      if (ref) {
        refEl.textContent = ref;
        refRow.style.display = 'flex';
      } else {
        refRow.style.display = 'none';
      }
    }

    const unitRow = document.getElementById('magValPopUnitPriceRow');
    const unitEl = document.getElementById('magValPopUnitPrice');
    if (unitRow && unitEl) {
      if (unitPrice) {
        unitEl.textContent = unitPrice;
        unitRow.style.display = 'flex';
      } else {
        unitRow.style.display = 'none';
      }
    }

    const discRow = document.getElementById('magValPopDiscountRow');
    const discEl = document.getElementById('magValPopDiscount');
    if (discRow && discEl) {
      if (discount) {
        discEl.textContent = discount;
        discRow.style.display = 'flex';
      } else {
        discRow.style.display = 'none';
      }
    }

    const qtyRow = document.getElementById('magValPopQtyRow');
    const qtyEl = document.getElementById('magValPopQty');
    if (qtyRow && qtyEl) {
      if (qty) {
        qtyEl.textContent = qty;
        qtyRow.style.display = 'flex';
      } else {
        qtyRow.style.display = 'none';
      }
    }

    const invRow = document.getElementById('magValPopInvoiceRow');
    const invEl = document.getElementById('magValPopInvoice');
    const openInvBtn = document.getElementById('magValPopOpenInvoiceBtn');
    if (invRow && invEl) {
      if (invoice) {
        invEl.textContent = invoice;
        invRow.style.display = 'flex';
        if (openInvBtn) {
          if (invoiceNumber) {
            openInvBtn.dataset.invoiceNumber = invoiceNumber;
            openInvBtn.dataset.invoiceDate = invoiceDate;
            openInvBtn.dataset.supplier = supplier;
            openInvBtn.dataset.article = article;
            openInvBtn.classList.remove('hidden');
          } else {
            openInvBtn.classList.add('hidden');
          }
        }
      } else {
        invRow.style.display = 'none';
        if (openInvBtn) openInvBtn.classList.add('hidden');
      }
    }

    const supRow = document.getElementById('magValPopSupplierRow');
    const supEl = document.getElementById('magValPopSupplier');
    if (supRow && supEl) {
      if (supplier && supplier !== '—') {
        supEl.textContent = supplier;
        supRow.style.display = 'flex';
      } else {
        supRow.style.display = 'none';
      }
    }

    const srcRow = document.getElementById('magValPopSourceRow');
    const srcEl = document.getElementById('magValPopSource');
    if (srcRow && srcEl) {
      if (source === 'pdf_invoice') {
        srcEl.textContent = '📄 Da fattura PDF fornitore';
        srcRow.style.display = 'flex';
      } else if (source === 'manual' || source === 'manual_valuation') {
        srcEl.textContent = '✏️ Inserimento manuale';
        srcRow.style.display = 'flex';
      } else if (source === 'giobby_invoice') {
        srcEl.textContent = '⚡ Da fattura acquisto Giobby';
        srcRow.style.display = 'flex';
      } else {
        srcRow.style.display = 'none';
      }
    }

    popover.classList.remove('hidden');

    const rect = trigger.getBoundingClientRect();
    const popWidth = Math.min(330, window.innerWidth - 24);
    popover.style.width = `${popWidth}px`;

    let left = rect.left + rect.width / 2 - popWidth / 2;
    if (left < 12) left = 12;
    if (left + popWidth > window.innerWidth - 12) {
      left = window.innerWidth - popWidth - 12;
    }

    const popHeight = popover.offsetHeight || 160;
    let top = rect.top - popHeight - 8;
    if (top < 12) {
      top = rect.bottom + 8;
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  });

  document.addEventListener('mouseout', e => {
    const trigger = e.target.closest('.js-mag-val-popover-trigger');
    if (!trigger) return;
    if (
      e.relatedTarget &&
      (e.relatedTarget.closest('#magValuationPopover') || e.relatedTarget.closest('.js-mag-val-popover-trigger') === trigger)
    ) {
      return;
    }
    scheduleHide();
  });

  document.addEventListener('focusin', e => {
    const trigger = e.target.closest('.js-mag-val-popover-trigger');
    if (trigger) trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  document.addEventListener('focusout', e => {
    const trigger = e.target.closest('.js-mag-val-popover-trigger');
    if (trigger) scheduleHide();
  });

  const openInvBtn = document.getElementById('magValPopOpenInvoiceBtn');
  if (openInvBtn) {
    openInvBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      popover.classList.add('hidden');
      openPurchaseInvoiceDetailModal({
        number: openInvBtn.dataset.invoiceNumber || '',
        date: openInvBtn.dataset.invoiceDate || '',
        supplier: openInvBtn.dataset.supplier || '',
        highlightArticle: openInvBtn.dataset.article || ''
      });
    });
  }
  document.getElementById('ftaDetailModalClose')?.addEventListener('click', () => {
    document.getElementById('ftaDetailModalOverlay')?.classList.add('hidden');
  });
  document.getElementById('ftaDetailModalOverlay')?.addEventListener('click', (e) => {
    if (e.target?.id === 'ftaDetailModalOverlay') {
      e.target.classList.add('hidden');
    }
  });
}

async function openPurchaseInvoiceDetailModal({ number, date, supplier, highlightArticle = '' }) {
  const overlay = document.getElementById('ftaDetailModalOverlay');
  const titleEl = document.getElementById('ftaDetailModalTitle');
  const bodyEl = document.getElementById('ftaDetailModalBody');
  const giobbyLink = document.getElementById('ftaDetailGiobbyLink');
  if (!overlay || !bodyEl) return;

  if (titleEl) {
    titleEl.textContent = `📄 Fattura di Acquisto N. ${number}${date ? ` del ${formatDateIt(date)}` : ''}`;
  }
  if (giobbyLink) {
    giobbyLink.classList.add('hidden');
    giobbyLink.href = '#';
  }
  bodyEl.innerHTML = '<div style="padding:18px;text-align:center;color:#64748b;">Caricamento righe fattura da Giobby...</div>';
  overlay.classList.remove('hidden');

  try {
    const qs = new URLSearchParams({ number, date, supplier }).toString();
    const res = await apiFetch(`/api/warehouse/invoice-detail?${qs}`);
    if (!res?.ok || !res.invoice) {
      bodyEl.innerHTML = `<div style="padding:14px;color:#b91c1c;">${escapeHtml(res?.error || 'Fattura non trovata su Giobby.')}</div>`;
      return;
    }
    const inv = res.invoice;
    if (giobbyLink && res.giobby_url) {
      giobbyLink.href = res.giobby_url;
      giobbyLink.classList.remove('hidden');
    }
    const hlWords = String(highlightArticle || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(w => w.length >= 4);

    const rowsHtml = (inv.rows || []).map(r => {
      const descLower = String(r.description || '').toLowerCase();
      const hitCount = hlWords.filter(w => descLower.includes(w)).length;
      const isMatch = hlWords.length > 0 && hitCount >= Math.min(2, hlWords.length);
      const discTxt = [r.dsc1 ? `-${r.dsc1}%` : '', r.dsc2 ? `-${r.dsc2}%` : ''].filter(Boolean).join(' ');
      return `
        <tr style="${isMatch ? 'background:#eff6ff;' : ''}">
          <td style="font-family:var(--mono);font-size:11px;">${escapeHtml(r.item_code || '—')}</td>
          <td>${isMatch ? '<strong>👉 </strong>' : ''}${escapeHtml(r.description)}</td>
          <td style="text-align:right;white-space:nowrap;">${r.qty !== null ? formatQty(r.qty) : '—'} ${escapeHtml(r.uom || '')}</td>
          <td style="text-align:right;white-space:nowrap;">${r.unit_price_list !== null ? formatEur(r.unit_price_list) : '—'}</td>
          <td style="text-align:center;white-space:nowrap;">${escapeHtml(discTxt || '—')}</td>
          <td style="text-align:right;white-space:nowrap;"><strong>${r.unit_price_net !== null ? formatEur(r.unit_price_net) : '—'}</strong></td>
          <td style="text-align:right;white-space:nowrap;"><strong>${r.total !== null ? formatEur(r.total) : '—'}</strong></td>
        </tr>
      `;
    }).join('');

    bodyEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:12px;">
        <div><strong>Fornitore:</strong> ${escapeHtml(inv.company_name || supplier || '—')}</div>
        <div><strong>Data:</strong> ${escapeHtml(formatDateIt(inv.doc_date))}</div>
        <div><strong>Totale doc.:</strong> ${formatEur(inv.total_amount)}</div>
        ${inv.reference ? `<div style="flex-basis:100%;font-size:12px;color:#475569;"><strong>Note / Rif.:</strong> ${escapeHtml(inv.reference)}</div>` : ''}
      </div>
      <table class="table" style="width:100%;font-size:12.5px;">
        <thead>
          <tr>
            <th>Codice</th>
            <th>Descrizione</th>
            <th style="text-align:right;">Q.tà</th>
            <th style="text-align:right;">Listino</th>
            <th style="text-align:center;">Sconto</th>
            <th style="text-align:right;">Netto Unit.</th>
            <th style="text-align:right;">Totale</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml || '<tr><td colspan="7" style="text-align:center;color:#64748b;">Nessuna riga disponibile.</td></tr>'}
        </tbody>
      </table>
    `;
  } catch (err) {
    bodyEl.innerHTML = `<div style="padding:14px;color:#b91c1c;">Errore: ${escapeHtml(err.message)}</div>`;
  }
}

function eyeSvg() {
  return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
}

function externalWorkSvg(code, completed) {
  if (completed) return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
  if (code === 'colore_campione') return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="13.5" cy="6.5" r="2.5"></circle><circle cx="17.5" cy="10.5" r="2.5"></circle><circle cx="8.5" cy="7.5" r="2.5"></circle><path d="M12 22a9 9 0 1 1 9-9c0 2.5-1.5 3.5-3.5 3.5H15a2 2 0 0 0-2 2v1.5c0 1.1-.9 2-1 2z"></path></svg>`;
  if (code === 'scala') return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20h4v-4h4v-4h4v-4h4"></path></svg>`;
  if (code === 'tori') return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 16c0-5 4-9 9-9h7v4h-7a5 5 0 0 0-5 5v4H4v-4z"></path></svg>`;
  return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15 8.5 22 9.3 17 14 18.2 21 12 17.7 5.8 21 7 14 2 9.3 9 8.5 12 2"></polygon></svg>`;
}

function toDefineWorkSvg(code, completed) {
  if (completed) return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
  return `<svg class="work-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`;
}

// ---------------- Hub & Views ----------------
function renderHubAndViews() {
  const isAdmin = state.currentUser === 'ADMIN';
  document.getElementById('hubAssocBtn').classList.toggle('hidden', !isAdmin);
  document.getElementById('hubIntercompanyBtn').classList.toggle('hidden', !isAdmin);
  if (!isAdmin && (state.hubView === 'assoc_queue' || state.hubView === 'intercompany')) {
    state.hubView = 'dashboard';
  }

  document.getElementById('appShell').classList.toggle('hub-collapsed', state.hubCollapsed);
  const toggleBtn = document.getElementById('hubToggleBtn');
  const toggleLabel = state.hubCollapsed ? 'Espandi Hub' : 'Comprimi Hub';
  toggleBtn.title = toggleLabel;
  toggleBtn.setAttribute('aria-label', toggleLabel);
  toggleBtn.innerHTML = state.hubCollapsed
    ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="13 17 18 12 13 7"></polyline><polyline points="6 17 11 12 6 7"></polyline></svg>`
    : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="11 17 6 12 11 7"></polyline><polyline points="18 17 13 12 18 7"></polyline></svg>`;

  document.querySelectorAll('.hub-item').forEach(btn => {
    const view = btn.dataset.hubView;
    if (view === 'ripristini') {
      btn.classList.toggle('active', state.hubView === 'dashboard' && state.purchaseTypeFilter === 'ripristini');
    } else if (view === 'ripristini_closed') {
      btn.classList.toggle('active', state.hubView === 'dashboard' && state.purchaseTypeFilter === 'ripristini_closed');
    } else if (view === 'decking') {
      btn.classList.toggle('active', state.hubView === 'dashboard' && state.purchaseTypeFilter === 'decking');
    } else if (view === 'wpc') {
      btn.classList.toggle('active', state.hubView === 'dashboard' && state.purchaseTypeFilter === 'wpc');
    } else if (view === 'in_magazzino_em') {
      btn.classList.toggle('active', state.hubView === 'in_magazzino_em' || (state.hubView === 'dashboard' && state.purchaseTypeFilter === 'in_magazzino_em'));
    } else if (view === 'dashboard') {
      btn.classList.toggle(
        'active',
        state.hubView === 'dashboard' &&
          state.purchaseTypeFilter !== 'ripristini' &&
          state.purchaseTypeFilter !== 'ripristini_closed' &&
          state.purchaseTypeFilter !== 'decking' &&
          state.purchaseTypeFilter !== 'wpc' &&
          state.purchaseTypeFilter !== 'in_magazzino_em'
      );
    } else {
      btn.classList.toggle('active', view === state.hubView);
    }
  });

  const sedeObj = SEDI_CONFIG.find(s => s.sede_code === state.selectedSede);
  const showSedeAlert = state.selectedSede !== 'ALL' && sedeObj && !sedeObj.is_active;
  document.getElementById('sedeUnavailableBanner').classList.toggle('hidden', !showSedeAlert);

  document.getElementById('viewDashboard').classList.toggle('hidden', state.hubView !== 'dashboard');
  document.getElementById('viewMagazzino')?.classList.toggle('hidden', state.hubView !== 'in_magazzino_em');
  document.getElementById('viewDdt').classList.toggle('hidden', state.hubView !== 'ddt_view');
  document.getElementById('viewAssocQueue').classList.toggle('hidden', state.hubView !== 'assoc_queue');
  document.getElementById('viewIntercompany').classList.toggle('hidden', state.hubView !== 'intercompany');

  let title = 'Cruscotto Commesse & Riconciliazione Materiali';
  if (state.hubView === 'in_magazzino_em') title = '📦 Giacenza Magazzino (Materiali con EM · Senza DDT Uscita)';
  else if (state.hubView === 'ddt_view') title = 'DDT Uscita (Vista Dedicata)';
  else if (state.hubView === 'assoc_queue') title = 'Associazioni da verificare';
  else if (state.hubView === 'intercompany') title = 'Intercompany Multisede';
  else if (state.purchaseTypeFilter === 'ripristini') title = '🛠️ Sezione Ripristini & Rilevigature (Attivi)';
  else if (state.purchaseTypeFilter === 'ripristini_closed') title = '📁 Sezione Ripristini Chiusi / Completati';
  else if (state.purchaseTypeFilter === 'decking') title = '🪵 Sezione Decking & Pavimentazioni Esterne';
  else if (state.purchaseTypeFilter === 'wpc') title = '🧱 Sezione WPC (Wood Plastic Composite)';
  else if (state.purchaseTypeFilter === 'in_magazzino_em') title = '📦 Giacenza Magazzino (Articoli con EM · Senza DDT Uscita)';

  document.getElementById('pageTitle').textContent = title;
}

// ---------------- KPIs & Dashboard Table ----------------
function renderKPIs() {
  const visible = getVisibleCommesse();
  const active = visible.filter(c => !isCommessaInHistory(c) && c.operational_status === 'active' && !c.ripristino_closed);

  const ofWithoutEmCommesse = active.filter(hasCommessaOfWithoutEm);
  const delayedOfCommesse = active.filter(hasCommessaDelayedSupplier);

  const kpiDelayedEl = document.getElementById('kpiDelayed');
  if (kpiDelayedEl) kpiDelayedEl.textContent = ofWithoutEmCommesse.length;

  const kpiDelayedHint = document.getElementById('kpiDelayedHint');
  if (kpiDelayedHint) {
    if (delayedOfCommesse.length > 0) {
      kpiDelayedHint.innerHTML = `<span style="color:#b91c1c;font-weight:700;">${delayedOfCommesse.length} in ritardo</span> su ${ofWithoutEmCommesse.length}`;
    } else {
      kpiDelayedHint.textContent = 'In attesa carico merce';
    }
  }

  const blockedCommesse = active.filter(isCommessaBlockedByMaterials);
  const urgentBlockedCommesse = blockedCommesse.filter(isCommessaAtRisk);

  const kpiBlockedEl = document.getElementById('kpiBlocked');
  if (kpiBlockedEl) kpiBlockedEl.textContent = blockedCommesse.length;

  const kpiBlockedHint = document.getElementById('kpiBlockedHint');
  if (kpiBlockedHint) {
    if (urgentBlockedCommesse.length > 0) {
      kpiBlockedHint.innerHTML = `<span style="color:#b91c1c;font-weight:700;">${urgentBlockedCommesse.length} urgenti</span> su ${blockedCommesse.length}`;
    } else {
      kpiBlockedHint.textContent = 'Manca OF o lavorazioni';
    }
  }

  const kpiRiskEl = document.getElementById('kpiRisk');
  if (kpiRiskEl) kpiRiskEl.textContent = active.filter(isCommessaAtRisk).length;
  const kpiWorkingsEl = document.getElementById('kpiWorkings');
  if (kpiWorkingsEl) kpiWorkingsEl.textContent = active.filter(hasPendingWorkings).length;
  document.getElementById('kpiReady').textContent = active.filter(c => computeCompletionPct(c) === 100).length;
  document.getElementById('kpiActive').textContent = active.length;

  const toVerifyLen = visible.filter(c => !isCommessaInHistory(c) && c.operational_status === 'to_verify').length;
  const historyLen = visible.filter(isCommessaInHistory).length;
  document.getElementById('countActive').textContent = active.length;
  document.getElementById('countToVerify').textContent = toVerifyLen;
  document.getElementById('countHistory').textContent = historyLen;
  const magCountActiveEl = document.getElementById('magCountActive');
  if (magCountActiveEl) magCountActiveEl.textContent = active.length;
  const magCountToVerifyEl = document.getElementById('magCountToVerify');
  if (magCountToVerifyEl) magCountToVerifyEl.textContent = toVerifyLen;
  const magCountHistoryEl = document.getElementById('magCountHistory');
  if (magCountHistoryEl) magCountHistoryEl.textContent = historyLen;
  document.getElementById('hubAssocCount').textContent = toVerifyLen;
  
  const ripCountEl = document.getElementById('hubRipristiniCount');
  if (ripCountEl) ripCountEl.textContent = visible.filter(c => isRipristinoCommessa(c) && !c.ripristino_closed && c.operational_status === 'active' && !isCommessaInHistory(c)).length;
  const ripClosedCountEl = document.getElementById('hubRipristiniClosedCount');
  if (ripClosedCountEl) ripClosedCountEl.textContent = visible.filter(c => isRipristinoCommessa(c) && c.ripristino_closed).length;
  const decCountEl = document.getElementById('hubDeckingCount');
  if (decCountEl) decCountEl.textContent = active.filter(isDeckingCommessa).length;
  const wpcCountEl = document.getElementById('hubWpcCount');
  if (wpcCountEl) wpcCountEl.textContent = active.filter(isWpcCommessa).length;
  const currentMagArticlesCount = extractWarehouseArticles(visible, state.giobbyDocs, { asOfDate: getMagazzinoDefaultDate() }).length;
  const magCountEl = document.getElementById('hubInMagazzinoCount');
  if (magCountEl) magCountEl.textContent = currentMagArticlesCount;
  const magTabCountEl = document.getElementById('countMagazzinoTab');
  if (magTabCountEl) magTabCountEl.textContent = currentMagArticlesCount;
  const magViewTabCountEl = document.getElementById('magCountMagazzinoTab');
  if (magViewTabCountEl) magViewTabCountEl.textContent = currentMagArticlesCount;

  document.getElementById('memoCountBadge').textContent = state.memos.length;

  document.querySelectorAll('.kpi-card').forEach(btn => btn.classList.toggle('active-kpi', state.kpiFilter === btn.dataset.kpi));
  document.getElementById('clearKpiFilterBtn').classList.toggle('hidden', !state.kpiFilter);
}

function matchesSearchTokens(text, query) {
  if (!query) return true;
  const tokens = String(query).toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = String(text || '').toLowerCase();
  return tokens.every(tok => hay.includes(tok));
}

function matchesCommessaSearch(c, query) {
  if (!query) return true;
  const tokens = String(query).toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  const docsText = getCommessaDocs(c)
    .map(x => `${x.doc?.doc_number || ''} ${x.doc?.contact_name || ''} ${x.doc?.reference || ''}`)
    .join(' ');
  const matsText = (c.materials || [])
    .map(m => `${m.item_code || ''} ${m.description || ''} ${m.supplier_name || ''}`)
    .join(' ');
  const aliasesText = Array.isArray(c.client_aliases) ? c.client_aliases.join(' ') : '';

  const searchable = [
    c.quote_code,
    c.client_name,
    aliasesText,
    c.agent_name,
    c.city,
    c.client_address,
    c.operational_notes,
    c.genesy_notes,
    docsText,
    matsText
  ].filter(Boolean).join(' ').toLowerCase();

  return tokens.every(tok => searchable.includes(tok));
}

function getFilteredDashboardRows() {
  const q = state.searchQuery.trim().toLowerCase();
  let rows = getVisibleCommesse();

  // 1. Se è espressamente richiesto il filtro "📄 Saldo Giobby", mostra tutte le commesse con saldo INTSAL
  if (state.onlyWithFtv) {
    rows = rows.filter(hasCommessaIntsalFtv);
    if (state.selectedSupplier && state.selectedSupplier !== 'ALL') {
      rows = rows.filter(c => hasCommessaSupplier(c, state.selectedSupplier));
    }
    if (q) {
      rows = rows.filter(c => matchesCommessaSearch(c, q));
    }
    return rows;
  }

  // 2. Se è attiva una ricerca testuale globale (senza filtri KPI o tipologia specifici), cerca in qualsiasi stato (Attive, Da verificare, Storico)
  if (q && !state.kpiFilter && state.purchaseTypeFilter === 'ALL') {
    if (state.selectedSupplier && state.selectedSupplier !== 'ALL') {
      rows = rows.filter(c => hasCommessaSupplier(c, state.selectedSupplier));
    }
    rows = rows.filter(c => matchesCommessaSearch(c, q));
    if (state.onlyWithAlerts) {
      rows = rows.filter(hasCommessaAlerts);
    }
    return rows;
  }

  // 3. Se siamo nel tab 'Storico', l'utente ha espressamente richiesto la visualizzazione dello Storico
  if (state.activeTab === 'history') {
    rows = rows.filter(isCommessaInHistory);
    if (state.selectedSupplier && state.selectedSupplier !== 'ALL') {
      rows = rows.filter(c => hasCommessaSupplier(c, state.selectedSupplier));
    }
    if (q) {
      rows = rows.filter(c => matchesCommessaSearch(c, q));
    }
    return rows;
  }

  // 3. Negli altri elenchi (Attive, Da verificare, Sezioni speciali e card KPI):
  // Le commesse in Storico NON DEVONO MAI APPARIRE
  rows = rows.filter(c => !isCommessaInHistory(c));

  // Filtro per il tab operativo corrente (Attive / Da verificare)
  rows = rows.filter(c => c.operational_status === state.activeTab);

  // Esclusione ripristini chiusi in 'Attive' generale
  if (state.activeTab === 'active' && state.purchaseTypeFilter !== 'ripristini_closed') {
    rows = rows.filter(c => !c.ripristino_closed);
  }

  // Sezioni speciali / tipologia acquisto
  if (state.purchaseTypeFilter !== 'ALL') {
    if (state.purchaseTypeFilter === 'in_magazzino_em') {
      rows = rows.filter(isCommessaInMagazzino);
    } else if (state.purchaseTypeFilter === 'ripristini') {
      rows = rows.filter(c => isRipristinoCommessa(c) && !c.ripristino_closed);
    } else if (state.purchaseTypeFilter === 'ripristini_closed') {
      rows = rows.filter(c => isRipristinoCommessa(c) && c.ripristino_closed);
    } else if (state.purchaseTypeFilter === 'decking') {
      rows = rows.filter(isDeckingCommessa);
    } else if (state.purchaseTypeFilter === 'wpc') {
      rows = rows.filter(isWpcCommessa);
    } else {
      rows = rows.filter(c => c.purchase_type === state.purchaseTypeFilter);
    }
  }

  if (state.kpiFilter && state.activeTab === 'active') {
    if (state.kpiFilter === 'delayed') rows = rows.filter(hasCommessaOfWithoutEm);
    else if (state.kpiFilter === 'at_risk') rows = rows.filter(isCommessaAtRisk);
    else if (state.kpiFilter === 'blocked_materials' || state.kpiFilter === 'workings_pending') rows = rows.filter(isCommessaBlockedByMaterials);
    else if (state.kpiFilter === 'ready_ship') rows = rows.filter(c => computeCompletionPct(c) === 100);
  }

  if (state.selectedSupplier && state.selectedSupplier !== 'ALL') {
    rows = rows.filter(c => {
      if (!hasCommessaSupplier(c, state.selectedSupplier)) return false;
      // Nella lista "Da ordinare / anomalie", se il fornitore selezionato ha già un OF collegato,
      // l'OF è già presente quindi la commessa non deve apparire per quel fornitore.
      if (state.kpiFilter === 'blocked_materials') {
        const target = String(state.selectedSupplier).trim().toUpperCase();
        const hasOfForSupplier = getCommessaDocs(c, 'OF').some(
          ({ doc }) => doc?.contact_name && doc.contact_name.trim().toUpperCase() === target
        );
        if (hasOfForSupplier) return false;
      }
      return true;
    });
  }

  if (q) {
    rows = rows.filter(c => matchesCommessaSearch(c, q));
  }

  if (state.onlyWithAlerts) {
    rows = rows.filter(hasCommessaAlerts);
  }

  return rows;
}

async function updateCommesseOperationalStatus(ids, newStatus) {
  const idList = Array.isArray(ids) ? ids : [ids];
  if (idList.length === 0) return;

  for (const id of idList) {
    const c = state.commesse.find(x => x.id === id || String(x.genesy_quote_id) === String(id) || x.quote_code === id);
    if (c) {
      c.operational_status = newStatus;
      c.manual_operational_status = newStatus;
      c.version = (c.version || 1) + 1;
    }
  }

  if (state.dataMode === 'genesy_live') {
    try {
      const res = await apiFetch('/api/commesse/set-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: idList, status: newStatus })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (Array.isArray(data.commesse)) {
        for (const up of data.commesse) {
          const idx = state.commesse.findIndex(x => x.id === up.id);
          if (idx !== -1) {
            state.commesse[idx].operational_status = up.operational_status;
            state.commesse[idx].manual_operational_status = up.manual_operational_status;
            state.commesse[idx].version = up.version;
          }
        }
      }
    } catch (err) {
      showToast(`Errore salvataggio stato: ${err.message}`);
    }
  }
  saveDemoState();

  const label = newStatus === 'history' ? 'spostata/e in "Storico"' : 'riportata/e in "Attive"';
  showToast(`${idList.length} commessa/e ${label}.`);
  renderAll();
}

async function updateCommesseRipristinoClosed(ids, closed) {
  const idList = Array.isArray(ids) ? ids : [ids];
  if (idList.length === 0) return;

  const isClosed = Boolean(closed);
  const nowIso = new Date().toISOString();

  for (const id of idList) {
    const c = state.commesse.find(x => x.id === id);
    if (c) {
      c.ripristino_closed = isClosed;
      if (isClosed) {
        c.ripristino_closed_at = nowIso;
      } else {
        delete c.ripristino_closed_at;
      }
      c.version = (c.version || 1) + 1;
    }
  }

  if (state.dataMode === 'genesy_live') {
    try {
      const res = await apiFetch('/api/commesse/set-ripristino-closed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: idList, closed: isClosed })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    } catch (err) {
      showToast(`Errore salvataggio ripristino chiuso: ${err.message}`);
    }
  } else {
    saveDemoState();
  }

  const label = isClosed ? 'spostata/e in "Ripristini Chiusi"' : 'riportata/e in "Ripristini Attivi"';
  showToast(`${idList.length} commessa/e ${label}.`);
  renderAll();
}

async function updateCommesseNoOfNeeded(ids, noOfNeeded) {
  const idList = Array.isArray(ids) ? ids : [ids];
  if (idList.length === 0) return;

  const isNoOf = Boolean(noOfNeeded);

  for (const id of idList) {
    const c = state.commesse.find(x => x.id === id);
    if (c) {
      c.no_of_needed = isNoOf;
      if (isNoOf) {
        if (c.operational_status === 'to_verify') {
          c.operational_status = 'active';
          c.manual_operational_status = 'active';
        }
        if (Array.isArray(c.materials)) {
          for (const mat of c.materials) {
            if (!mat.is_excluded && !mat.linked_of_id) {
              mat.is_ready = true;
              mat.receipt_status = 'pronto';
            }
          }
        }
      } else {
        if (Array.isArray(c.materials)) {
          for (const mat of c.materials) {
            if (!mat.is_excluded && !mat.linked_of_id && mat.source_type !== 'warehouse') {
              mat.is_ready = false;
              mat.receipt_status = mat.source_type === 'to_order' ? 'da_ordinare' : 'in_attesa';
            }
          }
        }
      }
      c.version = (c.version || 1) + 1;
    }
  }

  if (state.dataMode === 'genesy_live') {
    try {
      const res = await apiFetch('/api/commesse/set-no-of', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: idList, no_of_needed: isNoOf })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    } catch (err) {
      showToast(`Errore salvataggio stato: ${err.message}`);
    }
  } else {
    saveDemoState();
  }

  const msg = isNoOf
    ? `${idList.length === 1 ? 'Commessa contrassegnata' : `${idList.length} commesse contrassegnate`}: non necessita di OF (spostata in Attive).`
    : `Richiesta OF ripristinata per ${idList.length === 1 ? 'la commessa' : `${idList.length} commesse`}.`;
  showToast(msg);
  renderAll();
}

function updatePrintSelectionUI(visibleRows = null) {
  const allowedIds = new Set(getVisibleCommesse().map(c => c.id));
  for (const id of Array.from(state.selectedPrintIds)) {
    if (!allowedIds.has(id)) state.selectedPrintIds.delete(id);
  }
  const selCount = state.selectedPrintIds.size;
  const badge = document.getElementById('printSelBadge');
  const clearBtn = document.getElementById('clearPrintSelBtn');
  const scopeInfo = document.getElementById('printScopeInfo');
  if (selCount > 0) {
    badge.textContent = selCount;
    badge.classList.remove('hidden');
    clearBtn.classList.remove('hidden');
    scopeInfo.textContent = `Ambito: ${selCount} commesse selezionate`;
  } else {
    badge.classList.add('hidden');
    clearBtn.classList.add('hidden');
    scopeInfo.textContent = 'Ambito: commesse filtrate correnti';
  }

  const bulkBar = document.getElementById('bulkActionsBar');
  const bulkCount = document.getElementById('bulkSelectedCount');
  const bulkMoveRip = document.getElementById('bulkMoveRipristiniClosedBtn');
  const bulkRestoreRip = document.getElementById('bulkRestoreRipristiniActiveBtn');
  if (bulkBar && bulkCount) {
    if (selCount > 0) {
      bulkBar.classList.remove('hidden');
      bulkCount.textContent = `${selCount} ${selCount === 1 ? 'commessa selezionata' : 'commesse selezionate'}`;

      const selectedCommesse = getVisibleCommesse().filter(c => state.selectedPrintIds.has(c.id));
      const hasClosedRip = selectedCommesse.some(c => isRipristinoCommessa(c) && c.ripristino_closed);
      const hasActiveRip = selectedCommesse.some(c => isRipristinoCommessa(c) && !c.ripristino_closed);

      if (bulkMoveRip) {
        bulkMoveRip.classList.toggle('hidden', !hasActiveRip && state.purchaseTypeFilter !== 'ripristini');
      }
      if (bulkRestoreRip) {
        bulkRestoreRip.classList.toggle('hidden', !hasClosedRip && state.purchaseTypeFilter !== 'ripristini_closed');
      }
    } else {
      bulkBar.classList.add('hidden');
    }
  }

  const selectAllCb = document.getElementById('selectAllCommesseCb');
  if (selectAllCb && visibleRows) {
    selectAllCb.checked = visibleRows.length > 0 && visibleRows.every(r => state.selectedPrintIds.has(r.id));
  }
}

function getTargetCommesseForPrintOrExport(singleCommessa = null) {
  if (singleCommessa) return [singleCommessa];
  const visible = getVisibleCommesse();
  if (state.selectedPrintIds.size > 0) {
    return visible.filter(c => state.selectedPrintIds.has(c.id));
  }
  return getFilteredDashboardRows();
}

async function ensureEmDocRowsLoaded(commesseList) {
  if (state.dataMode !== 'genesy_live') return;
  const missingRowDocs = [];
  const seenIds = new Set();
  for (const c of commesseList || []) {
    for (const { doc } of getCommessaDocs(c, 'EM')) {
      if (!seenIds.has(doc.id) && (!Array.isArray(doc.rows) || doc.rows.length === 0)) {
        seenIds.add(doc.id);
        missingRowDocs.push(doc);
      }
    }
  }
  if (missingRowDocs.length > 0) {
    showToast(`Recupero dettaglio articoli per ${missingRowDocs.length} documenti EM...`);
    await Promise.all(
      missingRowDocs.map(doc =>
        apiFetch(`/api/giobby/doc-rows?docId=${encodeURIComponent(doc.id)}`)
          .then(r => r.json())
          .then(res => {
            if (res && res.ok && Array.isArray(res.rows) && res.rows.length > 0) {
              doc.rows = res.rows;
            }
          })
          .catch(() => {})
      )
    );
  }
}

async function openPrintPreview(mode, singleCommessa = null) {
  const fromMagView = mode === 'magazzino_em' && !singleCommessa && state.hubView === 'in_magazzino_em';
  let list = [];
  let extraCtx = {};

  if (fromMagView) {
    await ensureEmDocRowsLoaded(getVisibleCommesse());
    const magCtx = getMagazzinoFilteredContext();
    list = magCtx.filteredCommesse;
    extraCtx = {
      todayStr: getMagazzinoDefaultDate(),
      fromDate: magCtx.fromDate || null,
      asOfDate: magCtx.asOfDate,
      warehouseItems: magCtx.filteredItems,
      warehouseFilterSummary: magCtx.filterSummary
    };
  } else {
    list = getTargetCommesseForPrintOrExport(singleCommessa);
  }

  const html = generatePrintHtml(mode, list, {
    giobbyDocs: state.giobbyDocs,
    warehouseValuations: state.warehouseValuations,
    todayStr: extraCtx.todayStr || TODAY_STR,
    selectedSede: state.selectedSede,
    currentUser: state.currentUser,
    getEffectiveMaterialStatus,
    getMaterialDiscrepancies,
    isSupplierDelayed,
    materialStatusMeta: MATERIAL_STATUS_META,
    ...extraCtx
  });
  document.getElementById('printPreviewContent').innerHTML = html;
  const subTxt = fromMagView
    ? `· ${extraCtx.warehouseItems.length} articoli (${list.length} commesse)`
    : `· ${list.length} commesse`;
  document.getElementById('printPreviewSubtitle').textContent = subTxt;
  document.getElementById('printPreviewOverlay').classList.remove('hidden');
  document.getElementById('printDropdownMenu').classList.add('hidden');
}

function exportFilteredCsv() {
  const list = getTargetCommesseForPrintOrExport(null);
  const csv = generateCsvContent(list, {
    giobbyDocs: state.giobbyDocs,
    isSupplierDelayed
  });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `commesse_${state.selectedSede}_${TODAY_STR}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  document.getElementById('printDropdownMenu').classList.add('hidden');
  showToast(`Esportato CSV con ${list.length} commesse autorizzate.`);
}

async function exportMagazzinoExcel() {
  document.getElementById('printDropdownMenu')?.classList.add('hidden');

  const fromMagView = state.hubView === 'in_magazzino_em';
  let targetList = [];
  let asOfDate = null;
  let fromDate = null;
  let warehouseItems = null;
  let warehouseFilterSummary = '';

  if (fromMagView) {
    const visible = getVisibleCommesse();
    await ensureEmDocRowsLoaded(visible);
    const magCtx = getMagazzinoFilteredContext();
    targetList = magCtx.filteredCommesse;
    asOfDate = magCtx.asOfDate;
    fromDate = magCtx.fromDate || null;
    warehouseItems = magCtx.filteredItems;
    warehouseFilterSummary = magCtx.filterSummary;
    if (warehouseItems.length === 0) {
      showToast('Nessun articolo in magazzino per la data e i filtri selezionati.');
      return;
    }
  } else {
    const refDate = getMagazzinoDefaultDate();
    asOfDate = refDate;
    if (state.selectedPrintIds.size > 0) {
      targetList = getVisibleCommesse().filter(c => state.selectedPrintIds.has(c.id) && isCommessaInMagazzino(c, refDate));
    } else if (state.purchaseTypeFilter === 'in_magazzino_em') {
      targetList = getFilteredDashboardRows().filter(c => isCommessaInMagazzino(c, refDate));
    } else {
      targetList = getVisibleCommesse().filter(c => isCommessaInMagazzino(c, refDate));
    }
    if (targetList.length === 0) {
      showToast('Nessuna commessa presente in magazzino (con EM e senza DDT) per i filtri attuali.');
      return;
    }
    await ensureEmDocRowsLoaded(targetList);
  }

  const refDateStr = asOfDate || getMagazzinoDefaultDate();
  const blob = generateWarehouseXlsxBlob(targetList, {
    giobbyDocs: state.giobbyDocs,
    warehouseValuations: state.warehouseValuations,
    todayStr: getMagazzinoDefaultDate(),
    fromDate,
    asOfDate: refDateStr,
    warehouseItems,
    warehouseFilterSummary,
    selectedSede: state.selectedSede,
    currentUser: state.currentUser
  });
  const itemCount = warehouseItems
    ? warehouseItems.length
    : extractWarehouseArticles(targetList, state.giobbyDocs, {
        fromDate,
        asOfDate: refDateStr,
        warehouseValuations: state.warehouseValuations
      }).length;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const fileDateSuffix = fromDate ? `${fromDate}_al_${refDateStr}` : refDateStr;
  a.download = `giacenza_magazzino_EM_senza_DDT_${state.selectedSede}_${fileDateSuffix}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`Excel Giacenza Magazzino scaricato: ${targetList.length} commesse, ${itemCount} articoli.`);
}

function renderDashboardTable() {
  const showSedeCol = state.selectedSede === 'ALL';
  document.getElementById('thSedeCol').classList.toggle('hidden', !showSedeCol);

  const globInp = document.getElementById('globalSearchInput');
  if (globInp && globInp.value !== state.searchQuery) globInp.value = state.searchQuery;
  const globClearBtn = document.getElementById('clearGlobalSearchBtn');
  if (globClearBtn) globClearBtn.classList.toggle('hidden', !state.searchQuery.trim());

  const isSearchActive = Boolean(state.searchQuery.trim());
  // Opzione 1 - Vista Adattiva: la colonna DDT compare solo in Storico o in Ricerca. Nelle Attive viene nascosta per guadagnare spazio.
  const showDdtCol = state.activeTab === 'history' || isSearchActive;
  const thDdt = document.getElementById('thDdtCol');
  if (thDdt) thDdt.classList.toggle('hidden', !showDdtCol);

  const filteredWithoutAlertCheck = (() => {
    const prevAlerts = state.onlyWithAlerts;
    const prevFtv = state.onlyWithFtv;
    state.onlyWithAlerts = false;
    state.onlyWithFtv = false;
    const base = getFilteredDashboardRows();
    state.onlyWithAlerts = prevAlerts;
    state.onlyWithFtv = prevFtv;
    return base;
  })();

  const rows = getFilteredDashboardRows();
  if (state.clientSort === 'asc' || state.clientSort === 'desc') {
    const dir = state.clientSort === 'asc' ? 1 : -1;
    rows.sort((a, b) => compareClientsBySurname(a.client_name, b.client_name) * dir);
  } else if (state.deadlineSort === 'asc' || state.deadlineSort === 'desc') {
    const dir = state.deadlineSort === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const da = a.deadline_date || '';
      const db = b.deadline_date || '';
      if (!da && !db) return 0;
      if (!da) return 1;
      if (!db) return -1;
      return da.localeCompare(db) * dir;
    });
  } else {
    // All'apertura (senza ordinamento manuale), porta in cima le nuove commesse sincronizzate ancora da esaminare
    rows.sort((a, b) => {
      const na = isCommessaNew(a) ? 1 : 0;
      const nb = isCommessaNew(b) ? 1 : 0;
      if (na !== nb) return nb - na;
      if (na && nb) {
        return String(b.quote_date || '').localeCompare(String(a.quote_date || ''));
      }
      return 0;
    });
  }
  const clientSortIcon = document.getElementById('clientSortIcon');
  if (clientSortIcon) {
    clientSortIcon.textContent = state.clientSort === 'asc' ? '▲' : state.clientSort === 'desc' ? '▼' : '⇅';
    clientSortIcon.style.opacity = state.clientSort ? '1' : '0.7';
  }
  const sortIcon = document.getElementById('deadlineSortIcon');
  if (sortIcon) {
    sortIcon.textContent = state.deadlineSort === 'asc' ? '▲' : state.deadlineSort === 'desc' ? '▼' : '⇅';
    sortIcon.style.opacity = state.deadlineSort ? '1' : '0.7';
  }
  const alertsBtn = document.getElementById('alertsFilterBtn');
  const alertsCountEl = document.getElementById('alertsFilterCount');
  if (state.onlyWithAlerts) {
    alertsBtn.classList.add('active');
    alertsBtn.setAttribute('aria-pressed', 'true');
    alertsCountEl.textContent = rows.length;
    alertsCountEl.classList.remove('hidden');
  } else {
    alertsBtn.classList.remove('active');
    alertsBtn.setAttribute('aria-pressed', 'false');
    alertsCountEl.classList.add('hidden');
  }

  const ftvBtn = document.getElementById('ftvFilterBtn');
  const ftvCountEl = document.getElementById('ftvFilterCount');
  if (ftvBtn && ftvCountEl) {
    const ftvMatchesCount = getVisibleCommesse().filter(hasCommessaIntsalFtv).length;
    if (state.onlyWithFtv) {
      ftvBtn.classList.add('active');
      ftvBtn.setAttribute('aria-pressed', 'true');
      ftvCountEl.textContent = rows.length;
      ftvCountEl.classList.remove('hidden');
    } else {
      ftvBtn.classList.remove('active');
      ftvBtn.setAttribute('aria-pressed', 'false');
      if (ftvMatchesCount > 0) {
        ftvCountEl.textContent = ftvMatchesCount;
        ftvCountEl.classList.remove('hidden');
      } else {
        ftvCountEl.classList.add('hidden');
      }
    }
  }
  const clearSupBtn = document.getElementById('clearSupplierFilterBtn');
  if (clearSupBtn) {
    clearSupBtn.classList.toggle('hidden', !state.selectedSupplier || state.selectedSupplier === 'ALL');
  }
  void filteredWithoutAlertCheck;
  updatePrintSelectionUI(rows);

  const specialBanner = document.getElementById('specialSectionBanner');
  const specialIcon = document.getElementById('specialSectionIcon');
  const specialTitle = document.getElementById('specialSectionTitle');
  const specialDesc = document.getElementById('specialSectionDesc');
  const bannerExcelBtn = document.getElementById('bannerExportMagazzinoExcelBtn');
  const bannerPrintMagBtn = document.getElementById('bannerPrintMagazzinoBtn');
  if (bannerExcelBtn) bannerExcelBtn.classList.toggle('hidden', state.purchaseTypeFilter !== 'in_magazzino_em');
  if (bannerPrintMagBtn) bannerPrintMagBtn.classList.toggle('hidden', state.purchaseTypeFilter !== 'in_magazzino_em');
  if (specialBanner) {
    if (state.purchaseTypeFilter === 'in_magazzino_em') {
      const magItemsCount = extractWarehouseArticles(rows, state.giobbyDocs).length;
      specialBanner.className = 'special-section-banner theme-magazzino-em';
      if (specialIcon) specialIcon.textContent = '📦';
      if (specialTitle) specialTitle.textContent = 'Presente in Magazzino (con Entrata Merce · senza DDT Uscita)';
      if (specialDesc) specialDesc.textContent = `${rows.length} commesse in giacenza · ${magItemsCount} articoli entrati con EM e non ancora spediti con DDT`;
      specialBanner.classList.remove('hidden');
    } else if (state.purchaseTypeFilter === 'ripristini') {
      specialBanner.className = 'special-section-banner theme-ripristini';
      if (specialIcon) specialIcon.textContent = '🛠️';
      if (specialTitle) specialTitle.textContent = 'Sezione Ripristini & Rilevigature';
      if (specialDesc) specialDesc.textContent = `Commesse con lavorazioni di levigatura, ripristino o lamatura parquet (${rows.length} commesse visibili)`;
      specialBanner.classList.remove('hidden');
    } else if (state.purchaseTypeFilter === 'ripristini_closed') {
      specialBanner.className = 'special-section-banner theme-ripristini-closed';
      if (specialIcon) specialIcon.textContent = '📁';
      if (specialTitle) specialTitle.textContent = 'Sezione Ripristini Chiusi / Completati';
      if (specialDesc) specialDesc.textContent = `Ripristini archiviati manualmente (completati, senza materiali o lavorazioni non necessarie) (${rows.length} commesse visibili)`;
      specialBanner.classList.remove('hidden');
    } else if (state.purchaseTypeFilter === 'decking') {
      specialBanner.className = 'special-section-banner theme-decking';
      if (specialIcon) specialIcon.textContent = '🪵';
      if (specialTitle) specialTitle.textContent = 'Sezione Decking & Pavimentazioni Esterne';
      if (specialDesc) specialDesc.textContent = `Commesse con fornitura e posa decking (${rows.length} commesse visibili)`;
      specialBanner.classList.remove('hidden');
    } else if (state.purchaseTypeFilter === 'wpc') {
      specialBanner.className = 'special-section-banner theme-wpc';
      if (specialIcon) specialIcon.textContent = '🧱';
      if (specialTitle) specialTitle.textContent = 'Sezione WPC (Wood Plastic Composite)';
      if (specialDesc) specialDesc.textContent = `Commesse con fornitura o posa pedane, pavimentazioni e materiali in WPC composito (${rows.length} commesse visibili)`;
      specialBanner.classList.remove('hidden');
    } else {
      specialBanner.classList.add('hidden');
    }
  }

  const tbody = document.getElementById('commesseTbody');
  const emptyEl = document.getElementById('emptyTableState');
  if (rows.length === 0) {
    tbody.innerHTML = '';
    emptyEl.textContent = state.onlyWithAlerts
      ? 'Nessuna commessa con avvisi per i filtri selezionati'
      : 'Nessuna commessa trovata per i filtri o la sede selezionata.';
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  const purchaseMap = {
    warehouse: '<span class="badge badge-warehouse">Magazzino</span>',
    external: '<span class="badge badge-external">Acquisti esterni</span>',
    mixed: '<span class="badge badge-mixed">Mista</span>'
  };

  tbody.innerHTML = rows
    .map(c => {
      const ocDocs = getCommessaDocs(c, 'OC');
      const ofDocs = getCommessaDocs(c, 'OF');
      const ddtDocs = getCommessaDocs(c, 'DDT');
      const pct = computeCompletionPct(c);
      const blocked = isCommessaBlockedByMaterials(c);
      const sedeMeta = SEDI_CONFIG.find(s => s.sede_code === c.sede_code);

      const ocHtml = ocDocs.length
        ? `<button type="button" class="code-link" data-open-id="${c.id}" title="Apri scheda commessa ${c.quote_code}">${c.quote_code}</button> <a class="ddt-link" data-doc-id="${ocDocs[0].doc.id}" title="Anteprima OC e apri su Giobby Web">OC ${ocDocs[0].doc.doc_number} ↗</a>`
        : `<button type="button" class="code-link" data-open-id="${c.id}" style="color:var(--warning);background:#fffbeb;border-color:#fde68a;" title="Apri scheda commessa ${c.quote_code}">${c.quote_code} (senza OC)</button>`;

      let deadlineCls = '';
      if (c.operational_status !== 'history' && c.deadline_date) {
        const diff = daysDiff(c.deadline_date, TODAY_STR);
        if (diff < 0) deadlineCls = 'deadline-overdue';
        else if (diff <= 3) deadlineCls = 'deadline-soon';
      }

      const selectedOrderSuppliers = Array.from(new Set(
        (c.materials || [])
          .filter(m => !m.is_excluded && !m.linked_of_id && !m.manual_linked_of_id && m.source_type !== 'warehouse' && !m.is_ready && m.receipt_status !== 'pronto' && m.supplier_name && m.supplier_name.trim() && m.supplier_name !== '—')
          .map(m => m.supplier_name.trim())
      ));
      const orderSupBadgeHtml = selectedOrderSuppliers.length > 0
        ? `<span class="badge" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;font-size:11px;font-weight:600;white-space:nowrap;" title="Fornitore selezionato per l'ordine">🏭 ${escapeHtml(selectedOrderSuppliers.join(' · '))}</span>`
        : '';

      let suppliersHtml = '';
      if (state.kpiFilter === 'blocked_materials') {
        const hasBattOnly = hasPendingBattiscopaOrder(c);
        const missingMats = (c.materials || []).filter(
          m => !m.is_excluded && !m.linked_of_id && !m.manual_linked_of_id && m.source_type !== 'warehouse' && !m.is_ready && m.receipt_status !== 'pronto' && !isPureServiceOrNoteLine(m.description, m.item_code, m.qty_oc)
        );
        const isNoOf = Boolean(c.no_of_needed || (c.purchase_type === 'warehouse' && !hasBattOnly));
        const reqLabel = hasBattOnly
          ? '⚠️ Battiscopa da ordinare'
          : (ofDocs.length > 0 ? '⚠️ Manca altro OF' : '⚠️ Richiede OF');
        const missingTitle = missingMats.length > 0
          ? missingMats.map(m => `${m.description}${m.qty_oc ? ` (${m.qty_oc} ${m.uom || ''})` : ''}`).join(' · ')
          : '';
        suppliersHtml = `<div class="supplier-row" style="display:flex;align-items:center;gap:6px;padding:2px 3px;flex-wrap:wrap;">
          <button type="button" class="of-toggle-pill ${isNoOf ? 'pill-no-of' : 'pill-need-of'}" data-toggle-no-of="${c.id}" data-val="${isNoOf ? '0' : '1'}" title="${escapeHtml(missingTitle || `Stato attuale: ${reqLabel}`)}">
            ${isNoOf ? '⚡ Non serve OF' : reqLabel}
            <span class="switch-icon">⇄</span>
          </button>
          ${!isNoOf ? `<button type="button" class="btn btn-primary btn-xs" data-create-of="${c.id}" title="Compila e crea Ordine Fornitore su Giobby" style="font-size:11px;padding:3px 7px;white-space:nowrap;font-weight:600;">+ Crea OF</button>${orderSupBadgeHtml}` : ''}
        </div>`;
        if (missingMats.length > 0) {
          suppliersHtml += `<div style="font-size:11px;color:#b45309;margin-top:2px;line-height:1.3;" title="${escapeHtml(missingTitle)}">Da ordinare: ${escapeHtml(missingMats.slice(0, 2).map(m => m.description).join(' · '))}${missingMats.length > 2 ? ` (+${missingMats.length - 2})` : ''}</div>`;
        }
      } else if (ofDocs.length > 0) {
        const emDocs = getCommessaDocs(c, 'EM');
        suppliersHtml = `<div class="suppliers-stack">${ofDocs
          .map(({ doc }) => {
            const { matchedEm, emDate, received, delayed } = resolveOfEmInfo(doc, emDocs);
            const dateCls = received ? 'date-green' : delayed ? 'date-red' : 'date-neutral';
            const emDocForChip = matchedEm || doc;
            const emChip = emDate
              ? `<span class="em-chip" data-doc-id="${emDocForChip.id}" style="cursor:pointer;" title="Anteprima EM${matchedEm ? ` ${matchedEm.doc_number}` : ''}">EM: ${formatDateIt(emDate)} ↗</span>`
              : `<span class="chip-no-em ${delayed ? 'chip-no-em-delayed' : ''}" title="${delayed ? 'Fornitore in ritardo: consegna prevista superata senza Entrata Merce' : 'In attesa di Entrata Merce'}">${delayed ? '⚠️ Senza EM (In ritardo)' : 'Senza EM'}</span>`;
            return `<div class="supplier-row">
              <a class="supplier-link" data-doc-id="${doc.id}"><strong>OF ${doc.doc_number}</strong> · ${doc.contact_name} ↗</a>
              <span class="date-chip ${dateCls}">${delayed ? '⚠️ Prev: ' : 'Prev: '}${formatDateIt(doc.expected_date)}</span>
              ${emChip}
            </div>`;
          })
          .join('')}</div>`;
      } else {
        const hasBattOnly = hasPendingBattiscopaOrder(c);
        const isNoOf = Boolean(c.no_of_needed || (c.purchase_type === 'warehouse' && !hasBattOnly));
        const reqLabel = hasBattOnly ? '⚠️ Battiscopa da ordinare' : '⚠️ Richiede OF';
        suppliersHtml = `<div class="supplier-row" style="display:flex;align-items:center;gap:6px;padding:2px 3px;flex-wrap:wrap;">
          <button type="button" class="of-toggle-pill ${isNoOf ? 'pill-no-of' : 'pill-need-of'}" data-toggle-no-of="${c.id}" data-val="${isNoOf ? '0' : '1'}" title="Stato attuale: ${isNoOf ? 'Non serve OF' : reqLabel}. Clicca per commutare su ${isNoOf ? reqLabel : 'Non serve OF'}">
            ${isNoOf ? '⚡ Non serve OF' : reqLabel}
            <span class="switch-icon">⇄</span>
          </button>
          ${!isNoOf ? `<button type="button" class="btn btn-primary btn-xs" data-create-of="${c.id}" title="Compila e crea Ordine Fornitore su Giobby" style="font-size:11px;padding:3px 7px;white-space:nowrap;font-weight:600;">+ Crea OF</button>${orderSupBadgeHtml}` : ''}
        </div>`;
      }
      const docDiscrepancies = getCommessaDocDiscrepancies(c);
      if (state.kpiFilter !== 'blocked_materials' && docDiscrepancies.length > 0) {
        const discSummaries = docDiscrepancies.map(d => `${d.docType} ${d.docNumber} (anche: ${d.details})`).join('; ');
        suppliersHtml += `<div style="margin-top:3px;"><span class="badge badge-disc-wrap" title="⚠️ Documento con intestazione o righe promiscue/diverse: ${escapeHtml(discSummaries)}">⚠️ Rif. promiscuo: ${escapeHtml(discSummaries)}</span></div>`;
      }

      if (state.purchaseTypeFilter === 'in_magazzino_em') {
        const magItems = extractWarehouseArticles([c], state.giobbyDocs);
        if (magItems.length > 0) {
          suppliersHtml += `<div class="mag-items-preview">${magItems
            .map(item => {
              const qtyLabel = item.qty !== null ? `${formatQty(item.qty)}${item.uom ? ' ' + escapeHtml(item.uom) : ''}` : '—';
              const label = `${item.item_code ? `[${escapeHtml(item.item_code)}] ` : ''}${escapeHtml(item.description || '—')}`;
              return `<div class="mag-item-line" title="${label}"><span class="mag-item-desc">📦 ${label}</span><span class="mag-item-qty">${qtyLabel}</span></div>`;
            })
            .join('')}</div>`;
        }
      }

      const reqWorkings = (c.workings || []).filter(w => w.is_required);
      const workingsHtml = reqWorkings.length
        ? `<div class="workings-cell">${reqWorkings
            .map(w => {
              const cat = WORKINGS_CATALOG.find(x => x.code === w.code) || { category: 'external', label: w.code, short: 'W' };
              const displayLabel = (cat.is_custom && w.custom_text) ? w.custom_text : cat.label;
              const isPosaWork = w.code === 'graffiatura' || w.code === 'primer';
              const catLabel = isPosaWork ? 'In posa' : (cat.category === 'to_define' ? 'Da definire' : cat.category === 'external' ? 'Esterna' : 'Interna');
              const title = `${displayLabel} (${catLabel}${isPosaWork ? ' — al momento della posa, non blocca la spedizione' : ''}) — ${w.status}`;
              if (cat.category === 'to_define') {
                return `<span class="work-chip work-to-define work-${w.status}" title="${title}">${toDefineWorkSvg(w.code, w.status === 'completed')}<span>${escapeHtml(displayLabel)}</span></span>`;
              }
              if (cat.category === 'external') {
                return `<span class="work-chip work-external work-${w.status}" title="${title}">${externalWorkSvg(w.code, w.status === 'completed')}<span>${escapeHtml(cat.label)}</span></span>`;
              }
              return `<span class="work-chip work-internal work-${w.status}" title="${title}"><span>${escapeHtml(cat.short)}</span><span>${w.status === 'completed' ? '✓' : ''}</span></span>`;
            })
            .join('')}</div>`
        : '<span class="muted-text">—</span>';

      const ddtHtml = ddtDocs.length
        ? `<div class="ddt-stack">${ddtDocs.map(({ doc }) => `<a class="ddt-link" data-doc-id="${doc.id}">DDT ${doc.doc_number} ↗</a>`).join('')}</div>`
        : '<span class="muted-text">—</span>';

      let statusBadge = '<span class="badge badge-active">Attiva</span>';
      let rowToneCls = '';
      const hasDelayedSupplier = hasCommessaDelayedSupplier(c);
      const hasOpenLab = hasCommessaOpenLabWorkings(c);
      const matsReady = areCommessaMaterialsReady(c);
      const isOfWithoutEm = hasCommessaOfWithoutEm(c);
      const isDateOverdue = Boolean(c.deadline_date && daysDiff(c.deadline_date, TODAY_STR) < 0);

      if (isCommessaInHistory(c)) {
        statusBadge = '<span class="badge badge-history">Storico</span>';
      } else if (c.operational_status === 'to_verify') {
        statusBadge = '<span class="badge badge-verify">Da verificare</span>';
        rowToneCls = 'row-verify';
      } else if (pct === 100) {
        statusBadge = '<span class="badge badge-ready">Completa 100%</span>';
        rowToneCls = 'row-ready';
      } else if (isOfWithoutEm) {
        if (hasDelayedSupplier || isDateOverdue) {
          rowToneCls = 'row-delayed';
          statusBadge = '<span class="badge badge-danger" title="Ordine Fornitore emesso ma consegna fornitore in ritardo">In ritardo fornitore</span>';
        } else if (hasOpenLab) {
          statusBadge = '<span class="badge" style="background:#fff7ed;color:#c2410c;border:1px solid #fed7aa;" title="OF emesso: in attesa carico merce per avviare lavorazioni di laboratorio">In attesa carico (poi lavorazioni)</span>';
        } else {
          statusBadge = '<span class="badge" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;" title="OF emesso: in attesa scarico merce in magazzino">In attesa carico merce</span>';
        }
      } else if (hasDelayedSupplier || isDateOverdue) {
        rowToneCls = 'row-delayed';
        if (blocked) {
          statusBadge = (hasOpenLab && matsReady)
            ? '<span class="badge" style="background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe;">Da lavorare</span>'
            : '<span class="badge badge-blocked">Da ordinare</span>';
        }
      } else if (blocked) {
        if (hasOpenLab && matsReady) {
          statusBadge = '<span class="badge" style="background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe;">Da lavorare</span>';
          rowToneCls = 'row-working';
        } else if (hasPendingBattiscopaOrder(c)) {
          statusBadge = '<span class="badge badge-blocked">Battiscopa da ordinare</span>';
          rowToneCls = 'row-blocked';
        } else {
          statusBadge = '<span class="badge badge-blocked">Da ordinare</span>';
          rowToneCls = 'row-blocked';
        }
      }

      if (isCommessaNew(c)) {
        rowToneCls += ' row-new';
      }

      const hasOperationalNote = Boolean(c.operational_notes && c.operational_notes.trim().length > 0);
      const openReminders = (c.reminders || []).filter(r => !r.done);
      const overdueReminders = openReminders.filter(r => r.due_date && r.due_date < TODAY_STR);

      let alertsHtml = '';
      if (docDiscrepancies.length > 0) {
        const discTitle = docDiscrepancies
          .map(d => `${d.docType} ${d.docNumber}: ${d.details}`)
          .join('\n');
        alertsHtml += `<button type="button" class="row-alert-btn alert-rem-red" data-open-id="${c.id}" title="⚠️ Intestazione e riferimento diversi!\nDocumenti con riferimenti/articoli per altri clienti:\n${escapeHtml(discTitle)}\n(Clicca per aprire la scheda commessa)" style="background:#fff7ed;color:#c2410c;border:1px solid #fed7aa;font-weight:700;font-size:11px;padding:2px 5px;min-width:auto;">
          ⚠️ Rif
        </button>`;
      }
      if (hasOperationalNote) {
        alertsHtml += `<button type="button" class="row-alert-btn alert-note-blue" data-open-notes-id="${c.id}" title="Nota operativa presente (clicca per aprire)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>
        </button>`;
      }
      if (openReminders.length > 0) {
        alertsHtml += `<button type="button" class="row-alert-btn alert-rem-yellow" data-open-notes-id="${c.id}" title="${openReminders.length} promemoria aperti (clicca per aprire)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>
          <span>${openReminders.length}</span>
        </button>`;
      }
      if (overdueReminders.length > 0) {
        alertsHtml += `<button type="button" class="row-alert-btn alert-rem-red" data-open-notes-id="${c.id}" title="${overdueReminders.length} promemoria scaduti! (clicca per aprire)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>
          <span>${overdueReminders.length}</span>
        </button>`;
      }

      const partialDdtBadge = (!showDdtCol && ddtDocs.length > 0)
        ? `<div style="margin-top:3px;">${ddtDocs.map(({ doc }) => `<span class="badge badge-verify" data-doc-id="${doc.id}" style="font-size:10.5px;padding:1px 5px;cursor:pointer;" title="Anteprima DDT e apri su Giobby Web">📦 DDT ${doc.doc_number} (parz.) ↗</span>`).join(' ')}</div>`
        : '';

      const dismissedSet = new Set([...(c.dismissed_suggested_doc_ids || []), ...(c.rejected_doc_ids || [])]);
      const unlinkedSuggestedCount = (c.suggested_docs || []).filter(s => !(c.docs || []).some(l => l.doc_id === s.doc_id) && !dismissedSet.has(s.doc_id) && !isDocCommessaDifferent(c, s)).length;
      const suggestedBadge = (c.operational_status !== 'history' && unlinkedSuggestedCount > 0)
        ? `<div style="margin-top:3px;"><button type="button" class="badge badge-suggested" data-open-id="${c.id}" title="Trovati ${unlinkedSuggestedCount} documenti Giobby corrispondenti per nome/cognome — clicca per verificare">💡 ${unlinkedSuggestedCount} proposti</button></div>`
        : '';

      const isRip = isRipristinoCommessa(c);
      const isDec = isDeckingCommessa(c);
      const isWpc = isWpcCommessa(c);
      let specialBadges = '';
      if (isRip) {
        if (c.ripristino_closed) {
          specialBadges += `<span class="badge badge-ripristino-closed" title="Ripristino archiviato manualmente nei chiusi/completati">📁 Ripristino Chiuso</span> `;
        } else {
          specialBadges += `<span class="badge badge-ripristino" title="Commessa con lavorazione di ripristino o rilevigatura">🛠️ Ripristino</span> `;
        }
      }
      if (isWpc) specialBadges += `<span class="badge badge-wpc" title="Commessa con fornitura/posa WPC composito">🧱 WPC</span> `;
      else if (isDec) specialBadges += `<span class="badge badge-decking" title="Commessa con fornitura/posa decking o legno per esterni">🪵 Decking</span> `;
      if (c.no_of_needed && ofDocs.length === 0 && c.purchase_type !== 'warehouse' && !hasPendingBattiscopaOrder(c)) specialBadges += `<span class="badge" style="background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;" title="Commessa contrassegnata: nessun OF necessario">📦 Senza OF</span> `;
      if (isCommessaNew(c)) specialBadges += `<span class="badge badge-new" title="Nuova commessa non ancora revisionata. Apri la scheda, verifica prodotti e lavorazioni e salva per rimuovere l'evidenziazione.">✨ Nuova</span> `;

      const openLabWorkings = (c.workings || []).filter(
        w => LAB_WORKING_CODES.has(w.code) && w.is_required && w.status !== 'completed'
      );
      if (openLabWorkings.length > 0) {
        const labLabels = openLabWorkings.map(w => {
          const cat = WORKINGS_CATALOG.find(x => x.code === w.code);
          return (cat && cat.is_custom && w.custom_text) ? w.custom_text : (cat ? cat.label : w.code);
        }).join(', ');
        specialBadges += `<span class="badge" style="background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe;font-weight:600;" title="Lavorazioni richieste da completare: ${escapeHtml(labLabels)}">🛠️ ${escapeHtml(labLabels)}</span> `;
      }
      const specialBadgesHtml = specialBadges ? `<div style="margin-top:3px;display:flex;flex-wrap:wrap;gap:3px;">${specialBadges}</div>` : '';

      const ftvDocs = getCommessaDocs(c, 'FTV').filter(item => item.doc && item.doc.has_intsal);
      let ftvBadgeHtml = '';
      if (ftvDocs.length > 0) {
        const firstFtv = ftvDocs[0].doc;
        const totAmount = ftvDocs.reduce((sum, d) => sum + (d.doc?.total_amount || 0), 0);
        const amountStr = totAmount > 0 ? ` (${Math.round(totAmount).toLocaleString('it-IT')} €)` : '';
        const tooltip = ftvDocs.map(d => `FTV ${d.doc.doc_number} del ${formatDateIt(d.doc.doc_date)}: ${d.doc.intsal_desc || d.doc.reference || 'Saldo'}`).join('\n');
        const label = ftvDocs.length === 1
          ? `📄 Saldo FTV ${firstFtv.doc_number}`
          : `📄 ${ftvDocs.length} Saldi FTV`;
        ftvBadgeHtml = `<div style="margin-top:3px;"><span class="badge badge-ftv" data-doc-id="${firstFtv.id}" style="cursor:pointer;" title="Fattura di saldo INTSAL emessa su Giobby:\n${escapeHtml(tooltip)}\n(Clicca per visualizzare/aprire)">${label}${amountStr} ↗</span></div>`;
      }

      let searchListBadgeHtml = '';
      if (isSearchActive) {
        let listLabel = 'Attive';
        let listStyle = 'background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;';
        if (c.operational_status === 'history') {
          listLabel = 'Storico';
          listStyle = 'background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;';
        } else if (c.operational_status === 'to_verify') {
          listLabel = 'Da verificare';
          listStyle = 'background:#fef3c7;color:#b45309;border:1px solid #fde68a;';
        } else if (isRip && c.ripristino_closed) {
          listLabel = 'Ripristini Chiusi';
          listStyle = 'background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;';
        } else if (isRip) {
          listLabel = 'Ripristini';
          listStyle = 'background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe;';
        } else if (isWpc) {
          listLabel = 'Attive · WPC';
        } else if (isDec) {
          listLabel = 'Attive · Decking';
        }
        searchListBadgeHtml = `<div style="margin-top:3px;"><span class="badge" style="font-size:10.5px;padding:1px 6px;${listStyle}" title="Elenco in cui si trova la commessa">📂 ${listLabel}</span></div>`;
      }

      const isHist = isCommessaInHistory(c);
      const histActionBtn = isHist
        ? `<button type="button" class="row-action-btn action-restore" data-restore-active="${c.id}" title="Ripristina manualmente in Attive">↩️</button>`
        : `<button type="button" class="row-action-btn action-history" data-move-history="${c.id}" title="Sposta manualmente in Storico">📁</button>`;

      let rowActionBtn = histActionBtn;
      if (isRip && (state.purchaseTypeFilter === 'ripristini' || state.purchaseTypeFilter === 'ripristini_closed')) {
        if (c.ripristino_closed) {
          rowActionBtn = `<button type="button" class="row-action-btn action-restore" data-toggle-rip-closed="${c.id}" data-closed="0" title="Riporta in Ripristini Attivi">↩️</button>`;
        } else {
          rowActionBtn = `<button type="button" class="row-action-btn action-history" style="color:#7c3aed;background:#f5f3ff;border-color:#ddd6fe;" data-toggle-rip-closed="${c.id}" data-closed="1" title="Sposta in Ripristini Chiusi">📁</button>`;
        }
      }

      return `<tr class="${rowToneCls}">
        <td class="col-select"><input type="checkbox" data-print-sel="${c.id}" ${state.selectedPrintIds.has(c.id) ? 'checked' : ''} title="Seleziona commessa per stampa / esportazione" /></td>
        <td class="col-commessa">${ocHtml}${searchListBadgeHtml}${partialDdtBadge}${suggestedBadge}${specialBadgesHtml}${ftvBadgeHtml}<div class="sub-meta">${purchaseMap[c.purchase_type] || ''}</div></td>
        ${showSedeCol ? `<td class="col-sede"><span class="badge badge-sede">${sedeMeta ? sedeMeta.short : c.sede_code}</span></td>` : ''}
        <td class="col-cliente"><strong class="client-name-cell" data-open-id="${c.id}" style="cursor:pointer;" title="Clicca per aprire la scheda commessa">${(c.client_name || '').toUpperCase()}</strong><div class="sub-meta">Agente: ${c.agent_name}</div></td>
        <td class="col-deadline"><span class="deadline-pill ${deadlineCls}">${formatDateIt(c.deadline_date)}</span></td>
        <td class="col-fornitori">${suppliersHtml}</td>
        ${showDdtCol ? `<td class="col-ddt">${ddtHtml}</td>` : ''}
        <td class="status-cell col-status">
          <div class="status-top">${statusBadge}<span class="pct-label">${pct}%</span></div>
          <div class="progress-track"><div class="progress-fill ${pct === 100 ? 'is-100' : ''}" style="width:${pct}%"></div></div>
        </td>
        <td class="col-detail"><div class="row-alerts-group">${alertsHtml}${rowActionBtn}<button class="eye-btn" data-open-id="${c.id}" title="Apri dettaglio, riconciliazione e promemoria">${eyeSvg()}</button></div></td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-open-id]').forEach(btn => btn.addEventListener('click', () => openCommessaModal(btn.dataset.openId)));
  tbody.querySelectorAll('[data-open-notes-id]').forEach(btn => btn.addEventListener('click', () => openCommessaModal(btn.dataset.openNotesId, { focusNotes: true })));
  tbody.querySelectorAll('[data-move-history]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = e.currentTarget.dataset.moveHistory;
      await updateCommesseOperationalStatus([id], 'history');
    });
  });
  tbody.querySelectorAll('[data-restore-active]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = e.currentTarget.dataset.restoreActive;
      await updateCommesseOperationalStatus([id], 'active');
    });
  });
  tbody.querySelectorAll('[data-toggle-rip-closed]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = e.currentTarget.dataset.toggleRipClosed;
      const closed = e.currentTarget.dataset.closed === '1';
      await updateCommesseRipristinoClosed([id], closed);
    });
  });
  tbody.querySelectorAll('[data-toggle-no-of]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = e.currentTarget.dataset.toggleNoOf;
      const val = e.currentTarget.dataset.val === '1';
      await updateCommesseNoOfNeeded([id], val);
    });
  });
  tbody.querySelectorAll('[data-create-of]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const id = e.currentTarget.dataset.createOf;
      openCreateOfModal(id);
    });
  });
  tbody.querySelectorAll('[data-print-sel]').forEach(cb => {
    cb.addEventListener('change', e => {
      const id = e.target.dataset.printSel;
      if (e.target.checked) state.selectedPrintIds.add(id);
      else state.selectedPrintIds.delete(id);
      updatePrintSelectionUI(rows);
    });
  });
}

// ---------------- Modal + Quadro Riconciliazione Materiali ----------------
function openCommessaByIdOrCode(idOrCode) {
  const target = String(idOrCode || '').trim().toLowerCase();
  if (!target || !Array.isArray(state.commesse)) return false;
  const found = state.commesse.find(c =>
    String(c.id || '').toLowerCase() === target ||
    String(c.quote_code || '').toLowerCase() === target
  );
  if (!found) return false;
  state.hubView = 'dashboard';
  state.activeTab = found.operational_status === 'history' ? 'history' : 'ALL';
  renderAll();
  openCommessaModal(found.id);
  return true;
}

async function setCommessaNewFlag(commessaId, isNew) {
  const flag = Boolean(isNew);
  const idx = state.commesse.findIndex(c => c.id === commessaId);
  if (idx !== -1) {
    state.commesse[idx].is_new = flag;
    if (!flag) {
      state.commesse[idx].reviewed = true;
      state.commesse[idx].reviewed_at = new Date().toISOString();
    }
  }
  if (state.modalDraft && state.modalDraft.id === commessaId) {
    state.modalDraft.is_new = flag;
  }
  renderAll();
  if (state.modalDraft && state.modalDraft.id === commessaId) {
    renderModalContent();
  }
  try {
    await apiFetch('/api/commesse/set-new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: commessaId, is_new: flag })
    });
  } catch (_) {}
  try {
    window.parent?.postMessage({ type: 'nc-commessa-updated', commessaId, is_new: flag }, '*');
  } catch (_) {}
}

function openCommessaModal(commessaId, opts = {}) {
  const original = state.commesse.find(c => c.id === commessaId);
  if (!original) return;
  state.activeCommessaId = commessaId;
  state.modalKeepNewOnClose = false;
  syncCommessaMaterialsWithEm(original);
  state.modalDraft = clone(original);
  syncCommessaMaterialsWithEm(state.modalDraft);
  document.getElementById('modalErrorBox').classList.add('hidden');
  document.getElementById('modalQuickAssocBox').classList.add('hidden');
  renderModalContent();
  document.getElementById('commessaModalOverlay').classList.remove('hidden');

  if (opts.focusNotes) {
    const sec = document.getElementById('modalNotesRemindersSection');
    if (sec) {
      setTimeout(() => {
        sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
        sec.classList.add('section-highlight-pulse');
        setTimeout(() => sec.classList.remove('section-highlight-pulse'), 1800);
      }, 40);
    }
  }
}

function closeCommessaModal() {
  const closingId = state.activeCommessaId;
  const original = closingId ? state.commesse.find(c => c.id === closingId) : null;
  const shouldHideNew = Boolean(original?.is_new && !state.modalKeepNewOnClose);
  state.activeCommessaId = null;
  state.modalDraft = null;
  state.modalKeepNewOnClose = false;
  document.getElementById('commessaModalOverlay').classList.add('hidden');
  if (shouldHideNew && closingId) {
    setCommessaNewFlag(closingId, false);
  }
}

function renderModalContent() {
  const d = state.modalDraft;
  if (!d) return;

  syncCommessaMaterialsWithEm(d);
  const pct = computeCompletionPct(d);

  const isRipModal = isRipristinoCommessa(d);
  const isDecModal = isDeckingCommessa(d);
  const isWpcModal = isWpcCommessa(d);
  let modalSpecialBadges = '';
  if (isRipModal) {
    if (d.ripristino_closed) {
      modalSpecialBadges += '<span class="badge badge-ripristino-closed" style="margin-left:6px;font-size:11px;">📁 Ripristino Chiuso</span>';
    } else {
      modalSpecialBadges += '<span class="badge badge-ripristino" style="margin-left:6px;font-size:11px;">🛠️ Ripristino</span>';
    }
  }
  if (isWpcModal) modalSpecialBadges += '<span class="badge badge-wpc" style="margin-left:6px;font-size:11px;">🧱 WPC</span>';
  else if (isDecModal) modalSpecialBadges += '<span class="badge badge-decking" style="margin-left:6px;font-size:11px;">🪵 Decking</span>';
  const newToggleBtnHtml = d.is_new
    ? '<button type="button" id="modalToggleNewBtn" class="badge" style="margin-left:6px;font-size:11px;cursor:pointer;background:#dbeafe;color:#1d4ed8;border:1px solid #93c5fd;" title="Clicca per nascondere il badge Nuovo">✨ Nuovo</button>'
    : '<button type="button" id="modalToggleNewBtn" class="badge" style="margin-left:6px;font-size:11px;cursor:pointer;background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;" title="Ripristina il badge Nuovo">✨ Ripristina Nuovo</button>';
  document.getElementById('modalCommessaTitle').innerHTML = `Commessa ${d.quote_code} — ${d.client_name} ${modalSpecialBadges}${newToggleBtnHtml}`;
  document.getElementById('modalToggleNewBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const nextVal = !Boolean(d.is_new);
    state.modalKeepNewOnClose = nextVal;
    setCommessaNewFlag(d.id, nextVal);
    showToast(nextVal ? `Badge "Nuovo" ripristinato per ${d.quote_code}.` : `Badge "Nuovo" nascosto per ${d.quote_code}.`);
  });

  document.getElementById('modalSubtitle').textContent = `Sede: ${d.sede_code.toUpperCase()} · Agente: ${d.agent_name} · Pronta entro: ${formatDateIt(d.deadline_date)}`;
  document.getElementById('modalVersionLabel').textContent = `v${d.version}`;
  document.getElementById('modalPctText').textContent = `${pct}%`;
  const bar = document.getElementById('modalPctBar');
  bar.style.width = `${pct}%`;
  bar.classList.toggle('is-100', pct === 100);

  const pBadge = document.getElementById('modalPurchaseBadge');
  pBadge.className = `badge badge-${d.purchase_type}`;
  pBadge.textContent = d.purchase_type === 'warehouse' ? 'Solo Magazzino' : d.purchase_type === 'external' ? 'Acquisti Esterni' : 'Mista';

  const sBadge = document.getElementById('modalStatusBadge');
  if (d.operational_status === 'history') {
    sBadge.className = 'badge badge-history';
    sBadge.textContent = 'Storico (evasa / DDT completo)';
  } else if (d.operational_status === 'to_verify') {
    sBadge.className = 'badge badge-verify';
    sBadge.textContent = 'Da verificare';
  } else {
    const hasOfModal = getCommessaDocs(d, 'OF').length > 0;
    const isOfWithoutEmModal = hasCommessaOfWithoutEm(d);
    const isBlocked = isCommessaBlockedByMaterials(d);
    const hasOpenLabModal = hasCommessaOpenLabWorkings(d);
    const matsReadyModal = areCommessaMaterialsReady(d);
    
    if (pct === 100) {
      sBadge.className = 'badge badge-ready';
      sBadge.textContent = 'Pronta alla spedizione (100%)';
    } else if (isOfWithoutEmModal) {
      sBadge.className = 'badge badge-warning';
      sBadge.textContent = hasOpenLabModal ? 'In attesa carico merce (poi lavorazioni)' : 'In attesa carico merce (OF emesso)';
    } else if (isBlocked) {
      sBadge.className = 'badge badge-blocked';
      sBadge.textContent = hasOpenLabModal && matsReadyModal ? 'Da lavorare (lavorazioni di laboratorio)' : 'Da ordinare OF';
    } else {
      sBadge.className = 'badge badge-active';
      sBadge.textContent = 'Attiva';
    }
  }

  const toggleHistBtn = document.getElementById('modalToggleHistoryBtn');
  if (toggleHistBtn) {
    if (d.operational_status === 'history') {
      toggleHistBtn.textContent = '↩️ Riporta in Attive';
      toggleHistBtn.className = 'btn btn-ghost btn-sm';
    } else {
      toggleHistBtn.textContent = '📁 Sposta in Storico';
      toggleHistBtn.className = 'btn btn-secondary btn-sm';
    }
  }

  const toggleRipClosedBtn = document.getElementById('modalToggleRipristinoClosedBtn');
  if (toggleRipClosedBtn) {
    if (isRipModal) {
      toggleRipClosedBtn.classList.remove('hidden');
      if (d.ripristino_closed) {
        toggleRipClosedBtn.textContent = '↩️ Riporta in Ripristini Attivi';
        toggleRipClosedBtn.style.color = '#059669';
        toggleRipClosedBtn.style.borderColor = '#a7f3d0';
        toggleRipClosedBtn.style.background = '#ecfdf5';
      } else {
        toggleRipClosedBtn.textContent = '📁 Sposta in Ripristini Chiusi';
        toggleRipClosedBtn.style.color = '#7c3aed';
        toggleRipClosedBtn.style.borderColor = '#c4b5fd';
        toggleRipClosedBtn.style.background = '#f5f3ff';
      }
    } else {
      toggleRipClosedBtn.classList.add('hidden');
    }
  }

  const noOfBadge = document.getElementById('modalNoOfBadge');
  const modalOfDocs = getCommessaDocs(d, 'OF');
  const isWarehouseOnly = d.purchase_type === 'warehouse';
  if (noOfBadge) {
    noOfBadge.classList.toggle('hidden', !d.no_of_needed || modalOfDocs.length > 0 || isWarehouseOnly || hasPendingBattiscopaOrder(d));
  }

  const newBadge = document.getElementById('modalNewBadge');
  if (newBadge) {
    newBadge.classList.toggle('hidden', !isCommessaNew(d));
  }
  const newCommAlert = document.getElementById('modalNewCommessaAlert');
  if (newCommAlert) {
    newCommAlert.classList.toggle('hidden', !isCommessaNew(d));
  }

  const toggleNoOfBtn = document.getElementById('modalToggleNoOfBtn');
  if (toggleNoOfBtn) {
    if (modalOfDocs.length > 0 || isWarehouseOnly) {
      toggleNoOfBtn.classList.add('hidden');
    } else {
      toggleNoOfBtn.classList.remove('hidden');
      if (d.no_of_needed) {
        toggleNoOfBtn.textContent = '↩️ Richiede OF';
        toggleNoOfBtn.style.color = '#b45309';
        toggleNoOfBtn.style.borderColor = '#fde68a';
        toggleNoOfBtn.style.background = '#fffbeb';
        toggleNoOfBtn.title = 'Ripristina la richiesta di OF per questa commessa';
      } else {
        toggleNoOfBtn.textContent = '📦 Non necessita OF (Sposta in Attive)';
        toggleNoOfBtn.style.color = '#047857';
        toggleNoOfBtn.style.borderColor = '#a7f3d0';
        toggleNoOfBtn.style.background = '#ecfdf5';
        toggleNoOfBtn.title = 'Contrassegna la commessa come senza OF e spostala in Attive';
      }
    }
  }

  // Quadro Riconciliazione Materiali
  const commessaOfDocs = getCommessaDocs(d, 'OF');
  const knownSuppliers = getAllKnownSuppliers();
  const reconTbody = document.getElementById('modalReconTbody');
  reconTbody.innerHTML = d.materials.length
    ? d.materials
        .map((m, idx) => {
          const ofDoc = m.linked_of_id ? getDoc(m.linked_of_id) : null;
          const emDoc = m.linked_em_id ? getDoc(m.linked_em_id) : null;
          const stKey = getEffectiveMaterialStatus(m);
          const stMeta = MATERIAL_STATUS_META[stKey] || { label: stKey, cls: 'date-neutral' };
          const discrepancies = getMaterialDiscrepancies(m, d);
          const hasEm = Boolean(emDoc || m.linked_em_id || (ofDoc && (ofDoc.doc_status === 'GOOD_RECEIVED' || ofDoc.actual_receipt_date)));
          const hasOf = Boolean(ofDoc || m.linked_of_id);

          let srcBtn = '';
          if (m.source_type === 'warehouse') {
            srcBtn = `<button type="button" class="btn btn-xs" style="background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;font-weight:600;" data-mat-source="${idx}" ${m.is_excluded ? 'disabled' : ''} title="Disponibile in magazzino (nessun OF richiesto). Clicca per riportare ad acquisto fornitore">📦 Magazzino</button>`;
          } else if (hasEm) {
            srcBtn = `<button type="button" class="btn btn-xs" style="background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;font-weight:600;" data-mat-source="${idx}" ${m.is_excluded ? 'disabled' : ''} title="Merce arrivata tramite Entrata Merci. Clicca se invece disponibile da magazzino">🚚 Arrivato · 📦</button>`;
          } else if (hasOf) {
            srcBtn = `<button type="button" class="btn btn-xs" style="background:#fffbeb;color:#b45309;border:1px solid #fde68a;font-weight:600;" data-mat-source="${idx}" ${m.is_excluded ? 'disabled' : ''} title="Ordine fornitore emesso, in attesa di Entrata Merce. Clicca se invece disponibile da magazzino">⏳ Ordinato in attesa · 📦</button>`;
          } else {
            const curSup = String(m.supplier_name || '').trim();
            const curSupUpper = curSup.toUpperCase();
            const supOptions = (!curSup || knownSuppliers.some(s => s.toUpperCase() === curSupUpper))
              ? knownSuppliers
              : [curSup, ...knownSuppliers];
            srcBtn = `<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;">
              <button type="button" class="btn btn-xs" style="background:#fffbeb;color:#b45309;border:1px solid #fde68a;font-weight:600;" data-mat-source="${idx}" ${m.is_excluded ? 'disabled' : ''} title="Materiale da ordinare al fornitore. Clicca se invece disponibile da magazzino">⚠️ Da ordinare · 📦</button>
              <select class="form-select form-select-xs" data-mat-supplier="${idx}" ${m.is_excluded ? 'disabled' : ''} style="font-size:10.5px;padding:1px 4px;height:22px;max-width:170px;background:${curSup ? '#eff6ff' : '#fff'};border:1px solid ${curSup ? '#93c5fd' : '#cbd5e1'};border-radius:4px;color:${curSup ? '#1e40af' : '#475569'};font-weight:${curSup ? '600' : '400'};" title="Seleziona il fornitore a cui ordinare questo materiale">
                <option value="">🏭 Seleziona fornitore...</option>
                ${supOptions.map(s => `<option value="${escapeHtml(s)}" ${s.toUpperCase() === curSupUpper ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
              </select>
            </div>`;
          }

          let ofCellHtml = '';
          if (ofDoc) {
            ofCellHtml = `<div style="display:inline-flex;align-items:center;gap:3px;"><a class="code-link" data-doc-id="${ofDoc.id}">OF ${ofDoc.doc_number} ↗</a>${m.manual_linked_of_id ? `<button type="button" class="btn btn-ghost btn-xs text-danger" data-mat-unlink-of="${idx}" title="Rimuovi associazione manuale a questo OF" style="padding:0 3px;font-size:10px;line-height:1;">✕</button>` : ''}</div>`;
          } else if (commessaOfDocs.length > 0) {
            ofCellHtml = `<select class="form-select form-select-xs" data-mat-link-of="${idx}" style="font-size:10.5px;padding:1px 3px;height:22px;max-width:140px;background:#fff;border:1px solid #cbd5e1;border-radius:4px;" title="Associa manualmente questo materiale a uno degli OF della commessa se la descrizione differisce">
              <option value="">🔗 Collega a OF...</option>
              ${commessaOfDocs.map(it => `<option value="${it.doc.id}">OF ${it.doc.doc_number} · ${(it.doc.contact_name || '').slice(0, 14)}</option>`).join('')}
            </select>`;
          } else {
            ofCellHtml = '<span class="muted-text">OF: —</span>';
          }

          let emCellHtml = '';
          if (emDoc) {
            emCellHtml = `<a class="code-link" data-doc-id="${emDoc.id}">EM ${emDoc.doc_number} ↗</a>`;
          } else {
            emCellHtml = '<span class="muted-text">EM: —</span>';
          }

          return `<tr class="${m.is_excluded ? 'row-excluded' : ''}">
            <td>
              <div class="sub-meta" style="font-family:var(--mono);margin:0;">${m.item_code || 'NO-COD'}</div>
              <strong>${m.description}</strong>
              ${discrepancies.length ? `<div style="margin-top:3px;display:flex;flex-wrap:wrap;gap:4px;">${discrepancies.map(x => `<span class="badge badge-discrepancy">⚠ ${x}</span>`).join('')}</div>` : ''}
            </td>
            <td>${srcBtn}</td>
            <td style="font-family:var(--mono);white-space:nowrap;">
              OC: <strong>${m.qty_oc ?? '—'}</strong> ${m.uom || ''}
              ${m.qty_genesy && m.qty_genesy !== m.qty_oc ? `<br/><span style="font-size:10.5px;color:var(--text-muted);" title="Quantità netta da preventivo Genesy (prima di sfrido e colla)">Netto Genesy: ${m.qty_genesy}</span>` : ''}
              <br/>
              OF: <strong>${m.qty_of ?? '—'}</strong> · EM: <strong>${m.qty_em ?? '—'}</strong>
            </td>
            <td>
              ${ofCellHtml}<br/>
              ${emCellHtml}
            </td>
            <td><span class="badge ${stMeta.cls}">${stMeta.label}</span></td>
            <td style="text-align:center;">
              <input type="checkbox" data-mat-ready="${idx}" ${m.is_ready ? 'checked' : ''} ${m.is_excluded ? 'disabled' : ''} title="Pronto per la commessa (attivato automaticamente da Entrata Merci)" />
            </td>
            <td>
              <button class="btn btn-ghost btn-xs" data-mat-excl="${idx}">${m.is_excluded ? '↺ Ripristina' : 'Escludi'}</button>
            </td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="7" class="muted-text">Nessun materiale censito.</td></tr>';

  reconTbody.querySelectorAll('[data-mat-source]').forEach(btn => {
    btn.addEventListener('click', e => {
      const m = d.materials[Number(e.currentTarget.dataset.matSource)];
      if (m.source_type === 'warehouse') {
        m.source_type = m.linked_of_id ? 'purchase' : 'to_order';
        m.is_ready = false;
        m.physical_verified = false;
        m.receipt_status = m.linked_of_id ? 'ordinato' : 'da_ordinare';
      } else {
        m.source_type = 'warehouse';
        m.linked_of_id = null;
        m.qty_of = null;
        m.supplier_name = '';
        m.is_ready = true;
        m.physical_verified = true;
        m.receipt_status = 'pronto';
      }
      recomputePurchaseType(d);
      renderModalContent();
    });
  });
  reconTbody.querySelectorAll('[data-mat-supplier]').forEach(sel => {
    sel.addEventListener('change', e => {
      const m = d.materials[Number(e.currentTarget.dataset.matSupplier)];
      if (!m) return;
      m.supplier_name = e.currentTarget.value || '';
      renderModalContent();
    });
  });
  reconTbody.querySelectorAll('[data-mat-ready]').forEach(cb => {
    cb.addEventListener('change', e => {
      const m = d.materials[Number(e.target.dataset.matReady)];
      m.is_ready = e.target.checked;
      m.physical_verified = m.is_ready;
      if (m.is_ready) {
        if (!m.linked_of_id && m.source_type === 'to_order') {
          m.source_type = 'warehouse';
        }
        m.receipt_status = 'pronto';
      } else {
        m.receipt_status = m.source_type === 'warehouse' ? 'in_stock' : (m.linked_of_id ? 'ordinato' : 'da_ordinare');
      }
      recomputePurchaseType(d);
      renderModalContent();
    });
  });
  reconTbody.querySelectorAll('[data-mat-excl]').forEach(btn => {
    btn.addEventListener('click', e => {
      const m = d.materials[Number(e.target.dataset.matExcl)];
      m.is_excluded = !m.is_excluded;
      if (m.is_excluded) {
        m.is_ready = false;
        m.physical_verified = false;
      }
      recomputePurchaseType(d);
      renderModalContent();
    });
  });

  reconTbody.querySelectorAll('[data-mat-link-of]').forEach(sel => {
    sel.addEventListener('change', e => {
      const idx = Number(e.currentTarget.dataset.matLinkOf);
      const chosenOfId = e.currentTarget.value;
      if (!chosenOfId) return;
      const m = d.materials[idx];
      m.linked_of_id = chosenOfId;
      m.manual_linked_of_id = chosenOfId;
      m.source_type = 'purchase';
      m.receipt_status = 'ordinato';

      const chosenOf = getDoc(chosenOfId);
      const emDocs = getCommessaDocs(d, 'EM');
      const relatedEm = emDocs.find(it => it.doc.origin_doc_id === chosenOfId || it.doc.reference === chosenOfId) || (emDocs.length === 1 ? emDocs[0] : null);
      if (relatedEm) {
        m.linked_em_id = relatedEm.doc.id;
        m.is_ready = true;
        m.receipt_status = 'pronto';
      }
      recomputePurchaseType(d);
      renderModalContent();
      showToast(`Articolo associato all'OF ${chosenOf ? chosenOf.doc_number : ''}. Clicca "Salva modifiche" per confermare.`);
    });
  });

  reconTbody.querySelectorAll('[data-mat-unlink-of]').forEach(btn => {
    btn.addEventListener('click', e => {
      const idx = Number(e.currentTarget.dataset.matUnlinkOf);
      const m = d.materials[idx];
      m.linked_of_id = null;
      m.manual_linked_of_id = null;
      m.linked_em_id = null;
      m.is_ready = false;
      m.source_type = 'to_order';
      m.receipt_status = 'da_ordinare';
      recomputePurchaseType(d);
      renderModalContent();
      showToast('Collegamento manuale a OF rimosso.');
    });
  });

  // Lavorazioni
  const ensureWorking = code => {
    let w = d.workings.find(x => x.code === code);
    if (!w) {
      w = { code, is_required: false, status: 'pending', detected_auto: false };
      d.workings.push(w);
    }
    return w;
  };

  const renderWorkingsGroup = (elId, catName) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.innerHTML = WORKINGS_CATALOG.filter(c => c.category === catName)
      .map(cat => {
        const w = ensureWorking(cat.code);
        if (cat.is_custom) {
          return `<div class="working-row">
            <div class="working-left" style="flex:1;min-width:0;">
              <input type="checkbox" data-work-req="${cat.code}" ${w.is_required ? 'checked' : ''} />
              <input type="text" class="working-input-custom" data-work-custom-text="${cat.code}" value="${escapeHtml(w.custom_text || '')}" placeholder="Altro da definire (digita testo...)" />
            </div>
            <div class="working-controls">
              <select data-work-status="${cat.code}" ${!w.is_required ? 'disabled' : ''}>
                <option value="pending" ${w.status === 'pending' ? 'selected' : ''}>Richiesta</option>
                <option value="in_progress" ${w.status === 'in_progress' ? 'selected' : ''}>In corso</option>
                <option value="completed" ${w.status === 'completed' ? 'selected' : ''}>Completata</option>
              </select>
            </div>
          </div>`;
        }
        return `<div class="working-row">
          <div class="working-left">
            <input type="checkbox" data-work-req="${cat.code}" ${w.is_required ? 'checked' : ''} />
            <span><strong>${cat.label}</strong></span>
          </div>
          <div class="working-controls">
            <select data-work-status="${cat.code}" ${!w.is_required ? 'disabled' : ''}>
              <option value="pending" ${w.status === 'pending' ? 'selected' : ''}>Richiesta</option>
              <option value="in_progress" ${w.status === 'in_progress' ? 'selected' : ''}>In corso</option>
              <option value="completed" ${w.status === 'completed' ? 'selected' : ''}>Completata</option>
            </select>
          </div>
        </div>`;
      })
      .join('');

    el.querySelectorAll('[data-work-req]').forEach(cb => {
      cb.addEventListener('change', e => {
        ensureWorking(e.target.dataset.workReq).is_required = e.target.checked;
        renderModalContent();
      });
    });
    el.querySelectorAll('[data-work-status]').forEach(sel => {
      sel.addEventListener('change', e => {
        ensureWorking(e.target.dataset.workStatus).status = e.target.value;
        renderModalContent();
      });
    });
    el.querySelectorAll('[data-work-custom-text]').forEach(inp => {
      inp.addEventListener('input', e => {
        const code = e.target.dataset.workCustomText;
        const w = ensureWorking(code);
        w.custom_text = e.target.value;
        if (e.target.value.trim() && !w.is_required) {
          w.is_required = true;
          const cb = el.querySelector(`[data-work-req="${code}"]`);
          if (cb) cb.checked = true;
          const sel = el.querySelector(`[data-work-status="${code}"]`);
          if (sel) sel.disabled = false;
        }
      });
    });
  };
  renderWorkingsGroup('modalInternalWorkings', 'internal');
  renderWorkingsGroup('modalExternalWorkings', 'external');
  renderWorkingsGroup('modalToDefineWorkings', 'to_define');

  // Fornitori nel modale
  const ofDocs = getCommessaDocs(d, 'OF');
  const modalEmDocs = getCommessaDocs(d, 'EM');
  document.getElementById('modalSuppliersList').innerHTML = ofDocs.length
    ? ofDocs
        .map(({ doc }) => {
          const { emDate, received, delayed } = resolveOfEmInfo(doc, modalEmDocs);
          return `<div class="material-item">
            <div>
              <strong><a class="supplier-link" data-doc-id="${doc.id}">OF ${doc.doc_number} — ${doc.contact_name} ↗</a></strong>
              <div class="sub-meta">Prev: ${formatDateIt(doc.expected_date)} · EM: ${formatDateIt(emDate)} · ${received ? 'Ricevuta' : delayed ? 'In ritardo' : 'In attesa'}</div>
            </div>
          </div>`;
        })
        .join('')
    : '<div class="muted-text">Nessun ordine fornitore associato.</div>';

  // Documenti Giobby
  const allDocs = getCommessaDocs(d);
  const modalDiscrepancies = getCommessaDocDiscrepancies(d);
  document.getElementById('modalDocsList').innerHTML = allDocs.length
    ? allDocs
        .map(
          item => {
            const isFtv = item.doc.doc_type === 'FTV';
            const badgeClass = isFtv ? 'badge-ftv' : item.doc.doc_type === 'OC' ? 'badge-active' : item.doc.doc_type === 'OF' ? 'badge-warning' : item.doc.doc_type === 'EM' ? 'badge-ready' : 'badge-history';
            const badgeLabel = isFtv && item.doc.has_intsal ? 'FTV Saldo' : item.doc.doc_type;
            const amountInfo = isFtv && item.doc.total_amount ? ` · Tot: ${formatEur(item.doc.total_amount)}` : '';
            const docDisc = modalDiscrepancies.find(x => x.docId === item.doc.id);
            const discWarning = docDisc ? `<div style="margin-top:4px;padding:3px 6px;background:#fffbeb;border:1px solid #fde68a;border-radius:4px;font-size:11px;color:#c2410c;font-weight:600;">⚠️ Intestazione e riferimento diversi: ${escapeHtml(docDisc.details)}</div>` : '';
            return `<div class="material-item">
            <div>
              <span class="badge ${badgeClass}">${badgeLabel}</span>
              <a class="code-link" data-doc-id="${item.doc.id}"><strong>${item.doc.doc_type} ${item.doc.doc_number}</strong> ↗</a>
              ${getDocLinkBadgeHtml(item)}
              <div class="sub-meta">${item.doc.contact_name} · Rif: ${item.doc.reference || '—'}${amountInfo}${item.doc.intsal_desc ? `<br/><small style="color:#047857;font-weight:600;">${escapeHtml(item.doc.intsal_desc)}</small>` : ''}</div>
              ${discWarning}
            </div>
            <button class="btn btn-danger-outline btn-xs" data-unlink-doc="${item.doc.id}">Rimuovi</button>
          </div>`;
          }
        )
        .join('')
    : '<div class="muted-text">Nessun documento Giobby associato.</div>';

  document.querySelectorAll('[data-unlink-doc]').forEach(btn => {
    btn.addEventListener('click', e => {
      if (!confirm('Confermi la rimozione del collegamento?')) return;
      const unlinkedId = e.target.dataset.unlinkDoc;
      d.docs = d.docs.filter(l => l.doc_id !== unlinkedId);
      if (!Array.isArray(d.dismissed_suggested_doc_ids)) d.dismissed_suggested_doc_ids = [];
      if (!d.dismissed_suggested_doc_ids.includes(unlinkedId)) d.dismissed_suggested_doc_ids.push(unlinkedId);
      if (!Array.isArray(d.rejected_doc_ids)) d.rejected_doc_ids = [];
      if (!d.rejected_doc_ids.includes(unlinkedId)) d.rejected_doc_ids.push(unlinkedId);

      // Pulisci subito anche i materiali collegati a questo doc nella bozza
      for (const m of d.materials || []) {
        if (m.linked_of_id === unlinkedId) {
          m.linked_of_id = null;
          m.qty_of = null;
          m.receipt_status = m.source_type === 'warehouse' ? 'pronto' : 'da_ordinare';
        }
        if (m.linked_em_id === unlinkedId) {
          m.linked_em_id = null;
          m.qty_em = null;
          m.is_ready = false;
        }
      }

      const orig = state.commesse.find(c => c.id === d.id);
      if (orig) {
        orig.docs = (orig.docs || []).filter(l => l.doc_id !== unlinkedId);
        if (!Array.isArray(orig.dismissed_suggested_doc_ids)) orig.dismissed_suggested_doc_ids = [];
        if (!orig.dismissed_suggested_doc_ids.includes(unlinkedId)) orig.dismissed_suggested_doc_ids.push(unlinkedId);
        if (!Array.isArray(orig.rejected_doc_ids)) orig.rejected_doc_ids = [];
        if (!orig.rejected_doc_ids.includes(unlinkedId)) orig.rejected_doc_ids.push(unlinkedId);

        for (const m of orig.materials || []) {
          if (m.linked_of_id === unlinkedId) {
            m.linked_of_id = null;
            m.qty_of = null;
            m.receipt_status = m.source_type === 'warehouse' ? 'pronto' : 'da_ordinare';
          }
          if (m.linked_em_id === unlinkedId) {
            m.linked_em_id = null;
            m.qty_em = null;
            m.is_ready = false;
          }
        }
      }
      renderModalContent();
    });
  });

  // Proposte di associazione (Nome / Cognome)
  const dismissedSet = new Set([...(d.dismissed_suggested_doc_ids || []), ...(d.rejected_doc_ids || [])]);
  const linkedDocIds = new Set((d.docs || []).map(l => l.doc_id));
  const suggestedDocs = (d.suggested_docs || []).filter(s => !linkedDocIds.has(s.doc_id) && !dismissedSet.has(s.doc_id) && !isDocCommessaDifferent(d, s));
  const dismissedCount = (d.dismissed_suggested_doc_ids || []).length;
  const suggestedBox = document.getElementById('modalSuggestedDocsBox');
  const dismissedFooter = document.getElementById('modalDismissedSummary');

  if (suggestedBox) {
    if (suggestedDocs.length > 0 || dismissedCount > 0) {
      suggestedBox.classList.remove('hidden');
      document.getElementById('modalSuggestedCount').textContent = `${suggestedDocs.length} proposti`;

      const listEl = document.getElementById('modalSuggestedDocsList');
      if (suggestedDocs.length > 0) {
        listEl.innerHTML = suggestedDocs
          .map(s => {
            const badgeCls = getMatchBadgeClass(s.match_type);
            const isIntsal = s.doc_type === 'FTV' && (s.has_intsal || Boolean(getDoc(s.doc_id)?.has_intsal));
            const intsalBadge = isIntsal
              ? `<span class="badge-ftv" title="${escapeHtml(s.intsal_desc || 'Fattura di vendita con saldo finale INTSAL')}">📄 Fattura Saldo</span>`
              : '';
            const btnLabel = isIntsal ? '+ Collega Saldo (Archivia)' : '+ Associa';
            const btnStyle = isIntsal ? 'style="background:#059669;border-color:#047857;"' : '';
            return `<div class="suggested-doc-card ${isIntsal ? 'suggested-doc-intsal' : ''}">
              <div class="suggested-doc-info">
                <div class="suggested-doc-top">
                  <span class="badge-pct ${getPctBadgeClass(s.match_confidence)}">${s.match_confidence || 60}%</span>
                  <span class="badge badge-history">${s.doc_type}</span>
                  <strong><a class="code-link" data-doc-id="${s.doc_id}">${s.doc_type} ${s.doc_number} ↗</a></strong>
                  ${intsalBadge}
                  <span class="${badgeCls}">${s.match_label}</span>
                  <span class="muted-text" style="font-size:10px;">"${s.matched_word}"</span>
                  ${s.doc_date ? `<span class="date-chip date-neutral">${formatDateIt(s.doc_date)}</span>` : ''}
                </div>
                <div class="suggested-doc-meta" title="${s.contact_name} · Rif: ${s.reference || '—'}">${s.contact_name} · Rif: ${s.reference || '—'}</div>
              </div>
              <div class="suggested-doc-actions">
                <button type="button" class="btn btn-ghost btn-xs text-danger" data-suggest-discard="${s.doc_id}" title="Scarta proposta e non riproporla più per questa commessa">✕ Scarta</button>
                <button type="button" class="btn btn-primary btn-xs" ${btnStyle} data-suggest-link="${s.doc_id}" title="${isIntsal ? 'Associa Fattura di Saldo e archivia commessa in Storico' : 'Collega questo documento alla commessa'}">${btnLabel}</button>
              </div>
            </div>`;
          })
          .join('');
      } else {
        listEl.innerHTML = '<div class="muted-text" style="padding:6px 2px;">Tutte le proposte per questa commessa sono state associate o scartate.</div>';
      }

      if (dismissedFooter) {
        if (dismissedCount > 0) {
          dismissedFooter.innerHTML = `<span>🚫 ${dismissedCount} proposta/e scartata/e (non verranno riproposte)</span><button type="button" id="modalRestoreDismissedBtn" class="suggested-restore-link">↺ Ripristina scartate</button>`;
          dismissedFooter.classList.remove('hidden');
          const restoreBtn = document.getElementById('modalRestoreDismissedBtn');
          if (restoreBtn) {
            restoreBtn.onclick = () => {
              d.dismissed_suggested_doc_ids = [];
              d.rejected_doc_ids = [];
              const orig = state.commesse.find(c => c.id === d.id);
              if (orig) {
                orig.dismissed_suggested_doc_ids = [];
                orig.rejected_doc_ids = [];
              }
              if (state.dataMode === 'genesy_live') {
                apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) }).catch(console.error);
              } else {
                saveDemoState();
              }
              showToast('Proposte scartate ripristinate per la commessa.');
              renderModalContent();
              renderDashboardTable();
            };
          }
        } else {
          dismissedFooter.classList.add('hidden');
        }
      }

      suggestedBox.querySelectorAll('[data-suggest-link]').forEach(btn => {
        btn.addEventListener('click', async e => {
          const docId = e.currentTarget.dataset.suggestLink;
          if (!Array.isArray(d.docs)) d.docs = [];
          if (!d.docs.some(l => l.doc_id === docId)) {
            d.docs.push({ doc_id: docId, link_source: 'manual', link_status: 'active' });
          }
          const docObj = getDoc(docId);
          if (docObj && docObj.doc_type === 'FTV' && docObj.has_intsal) {
            d.operational_status = 'history';
            d.manual_operational_status = 'history';
            d.association_status = 'manual_ok';
            d.queue_reason = null;
            showToast(`Fattura di Saldo ${docObj.doc_number} collegata: commessa archiviata in Storico.`);
          } else if (docObj && docObj.doc_type === 'OC' && d.operational_status === 'to_verify') {
            d.operational_status = 'active';
            d.manual_operational_status = 'active';
            d.association_status = 'manual_ok';
            d.queue_reason = null;
            showToast(`OC ${docObj.doc_number} associato: commessa passata in Attive.`);
          } else {
            showToast(`Documento ${docObj ? docObj.doc_number : docId} associato alla commessa.`);
          }
          if (docObj && (docObj.doc_type === 'EM' || docObj.doc_type === 'OF')) {
            syncCommessaMaterialsWithEm(d);
          }

          // Aggiorna l'oggetto commessa originale in memoria e su server immediatamente
          const orig = state.commesse.find(c => c.id === d.id);
          if (orig) {
            orig.docs = clone(d.docs);
            orig.operational_status = d.operational_status;
            orig.manual_operational_status = d.manual_operational_status;
            orig.association_status = d.association_status;
            orig.queue_reason = d.queue_reason;
            syncCommessaMaterialsWithEm(orig);
          }

          if (state.dataMode === 'genesy_live') {
            try {
              const res = await apiFetch('/api/commesse/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(d)
              });
              const saveRes = await res.json();
              if (saveRes.ok && saveRes.commessa && orig) {
                Object.assign(orig, saveRes.commessa);
              }
            } catch (err) {
              console.error('Errore salvataggio associazione manuale:', err);
            }
          } else {
            saveDemoState();
          }

          renderModalContent();
          renderDashboardTable();
        });
      });

      suggestedBox.querySelectorAll('[data-suggest-discard]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const docId = e.currentTarget.dataset.suggestDiscard;
          if (!Array.isArray(d.dismissed_suggested_doc_ids)) d.dismissed_suggested_doc_ids = [];
          if (!d.dismissed_suggested_doc_ids.includes(docId)) d.dismissed_suggested_doc_ids.push(docId);
          if (!Array.isArray(d.rejected_doc_ids)) d.rejected_doc_ids = [];
          if (!d.rejected_doc_ids.includes(docId)) d.rejected_doc_ids.push(docId);
          if (Array.isArray(d.suggested_docs)) d.suggested_docs = d.suggested_docs.filter(s => s.doc_id !== docId);

          const orig = state.commesse.find(c => c.id === d.id);
          if (orig) {
            if (!Array.isArray(orig.dismissed_suggested_doc_ids)) orig.dismissed_suggested_doc_ids = [];
            if (!orig.dismissed_suggested_doc_ids.includes(docId)) orig.dismissed_suggested_doc_ids.push(docId);
            if (!Array.isArray(orig.rejected_doc_ids)) orig.rejected_doc_ids = [];
            if (!orig.rejected_doc_ids.includes(docId)) orig.rejected_doc_ids.push(docId);
            if (Array.isArray(orig.suggested_docs)) orig.suggested_docs = orig.suggested_docs.filter(s => s.doc_id !== docId);
          }

          if (state.dataMode === 'genesy_live') {
            apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) })
              .then(r => r.json())
              .then(res => {
                if (res?.ok && res.commessa) {
                  d.version = res.commessa.version;
                  if (orig) orig.version = res.commessa.version;
                }
              })
              .catch(console.error);
          } else {
            saveDemoState();
          }

          const docObj = getDoc(docId);
          const docName = docObj ? `${docObj.doc_type} ${docObj.doc_number}` : docId;
          showToast(`Proposta ${docName} scartata. Non verrà più riproposta.`);
          renderModalContent();
          renderDashboardTable();
        });
      });

      const dismissAllBtn = document.getElementById('modalDismissAllSuggestedBtn');
      if (dismissAllBtn) {
        dismissAllBtn.disabled = suggestedDocs.length === 0;
        dismissAllBtn.onclick = () => {
          if (suggestedDocs.length === 0) return;
          if (!Array.isArray(d.dismissed_suggested_doc_ids)) d.dismissed_suggested_doc_ids = [];
          if (!Array.isArray(d.rejected_doc_ids)) d.rejected_doc_ids = [];
          const count = suggestedDocs.length;
          for (const s of suggestedDocs) {
            if (!d.dismissed_suggested_doc_ids.includes(s.doc_id)) d.dismissed_suggested_doc_ids.push(s.doc_id);
            if (!d.rejected_doc_ids.includes(s.doc_id)) d.rejected_doc_ids.push(s.doc_id);
          }

          const orig = state.commesse.find(c => c.id === d.id);
          if (orig) {
            if (!Array.isArray(orig.dismissed_suggested_doc_ids)) orig.dismissed_suggested_doc_ids = [];
            if (!Array.isArray(orig.rejected_doc_ids)) orig.rejected_doc_ids = [];
            for (const s of suggestedDocs) {
              if (!orig.dismissed_suggested_doc_ids.includes(s.doc_id)) orig.dismissed_suggested_doc_ids.push(s.doc_id);
              if (!orig.rejected_doc_ids.includes(s.doc_id)) orig.rejected_doc_ids.push(s.doc_id);
            }
          }

          if (state.dataMode === 'genesy_live') {
            apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) }).catch(console.error);
          } else {
            saveDemoState();
          }

          showToast(`Scartate ${count} proposte. Non verranno più riproposte.`);
          renderModalContent();
          renderDashboardTable();
        };
      }

      const acceptAllBtn = document.getElementById('modalAcceptAllSuggestedBtn');
      if (acceptAllBtn) {
        acceptAllBtn.disabled = suggestedDocs.length === 0;
        acceptAllBtn.onclick = async () => {
          if (!Array.isArray(d.docs)) d.docs = [];
          let ocAdded = false;
          let ofAdded = false;
          let emAdded = false;
          let ftvIntsalAdded = false;
          for (const s of suggestedDocs) {
            if (!d.docs.some(l => l.doc_id === s.doc_id)) {
              d.docs.push({ doc_id: s.doc_id, link_source: 'manual', link_status: 'active' });
              if (s.doc_type === 'OC') ocAdded = true;
              if (s.doc_type === 'OF') ofAdded = true;
              if (s.doc_type === 'EM') emAdded = true;
              if (s.doc_type === 'FTV' && (s.has_intsal || Boolean(getDoc(s.doc_id)?.has_intsal))) ftvIntsalAdded = true;
            }
          }
          if (ftvIntsalAdded) {
            d.operational_status = 'history';
            d.manual_operational_status = 'history';
            d.association_status = 'manual_ok';
            d.queue_reason = null;
          } else if (ocAdded && d.operational_status === 'to_verify') {
            d.operational_status = 'active';
            d.manual_operational_status = 'active';
            d.association_status = 'manual_ok';
            d.queue_reason = null;
          }
          if (emAdded || ofAdded) {
            syncCommessaMaterialsWithEm(d);
          }

          // Aggiorna l'oggetto commessa originale in memoria e su server immediatamente
          const orig = state.commesse.find(c => c.id === d.id);
          if (orig) {
            orig.docs = clone(d.docs);
            orig.operational_status = d.operational_status;
            orig.manual_operational_status = d.manual_operational_status;
            orig.association_status = d.association_status;
            orig.queue_reason = d.queue_reason;
            syncCommessaMaterialsWithEm(orig);
          }

          if (state.dataMode === 'genesy_live') {
            try {
              const res = await apiFetch('/api/commesse/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(d)
              });
              const saveRes = await res.json();
              if (saveRes.ok && saveRes.commessa && orig) {
                Object.assign(orig, saveRes.commessa);
              }
            } catch (err) {
              console.error('Errore salvataggio associazione manuale:', err);
            }
          } else {
            saveDemoState();
          }

          showToast(`Associate tutte le ${suggestedDocs.length} proposte alla commessa.`);
          renderModalContent();
          renderDashboardTable();
        };
      }
    } else {
      suggestedBox.classList.add('hidden');
    }
  }

  document.getElementById('modalNotesInput').value = d.operational_notes || '';
  document.getElementById('modalGenesyNotes').textContent = d.genesy_notes ? `Note Genesy (sola lettura): "${d.genesy_notes}"` : '';

  // Promemoria specifici della commessa
  if (!Array.isArray(d.reminders)) d.reminders = [];
  const openRems = d.reminders.filter(r => !r.done).length;
  document.getElementById('modalRemindersOpenCount').textContent = `${openRems} aperti`;
  const remListEl = document.getElementById('modalRemindersList');
  remListEl.innerHTML = d.reminders.length
    ? d.reminders
        .map(
          (r, idx) => `<div class="commessa-rem-row ${r.done ? 'is-done' : ''}">
            <input type="checkbox" data-rem-done="${idx}" ${r.done ? 'checked' : ''} title="Segna completato" />
            <input type="text" class="rem-text-input" data-rem-text="${idx}" value="${String(r.text || '').replace(/"/g, '&quot;')}" />
            ${r.due_date ? `<span class="rem-meta-pill" title="Scadenza">📅 ${formatDateIt(r.due_date)}</span>` : ''}
            ${r.assignee ? `<span class="rem-meta-pill" title="Responsabile">👤 ${r.assignee}</span>` : ''}
            <button type="button" class="btn btn-ghost btn-xs" data-rem-del="${idx}" title="Elimina promemoria">✕</button>
          </div>`
        )
        .join('')
    : '<div class="muted-text">Nessun promemoria specifico per questa commessa.</div>';

  remListEl.querySelectorAll('[data-rem-done]').forEach(cb => {
    cb.addEventListener('change', e => {
      d.reminders[Number(e.target.dataset.remDone)].done = e.target.checked;
      renderModalContent();
    });
  });
  remListEl.querySelectorAll('[data-rem-text]').forEach(inp => {
    inp.addEventListener('input', e => {
      d.reminders[Number(e.target.dataset.remText)].text = e.target.value;
    });
  });
  remListEl.querySelectorAll('[data-rem-del]').forEach(btn => {
    btn.addEventListener('click', e => {
      d.reminders.splice(Number(e.target.dataset.remDel), 1);
      renderModalContent();
    });
  });
}

function getMatchBadgeClass(matchType) {
  if (matchType === 'address') return 'badge-match-address';
  if (matchType === 'full') return 'badge-match-full';
  if (matchType === 'material_qty') return 'badge-match-qty';
  return 'badge-match-surname';
}

function getPctBadgeClass(score) {
  const num = Number(score) || 0;
  if (num >= 95) return 'badge-pct-100';
  if (num >= 85) return 'badge-pct-high';
  if (num >= 70) return 'badge-pct-mid';
  return 'badge-pct-low';
}

function getDocLinkBadgeHtml(link) {
  if (link.link_source === 'manual') {
    return '<span class="badge badge-mixed">Manuale</span>';
  }
  const conf = link.match_confidence || (link.link_source === 'auto_giobby_id' ? 100 : link.link_source === 'auto_ref' ? 95 : 85);
  let cls = 'badge-pct-high';
  if (conf >= 95) cls = 'badge-pct-100';
  else if (conf < 85) cls = 'badge-pct-mid';
  return `<span class="badge-pct-tag ${cls}">Auto ${conf}%</span>`;
}

function docMatchesSearch(doc, q) {
  if (!q) return true;
  const base = `${doc.doc_number || ''} ${doc.contact_name || ''} ${doc.reference || ''} ${doc.dest_address || ''} ${doc.dest_city || ''} ${doc.dest_company || ''}`;
  let rowText = '';
  if (Array.isArray(doc.rows)) {
    rowText = doc.rows.map(r => `${r.code || ''} ${r.description || ''} ${r.qty || ''} ${r.um || ''}`).join(' ');
  }
  return matchesSearchTokens(`${base} ${rowText}`, q);
}

function renderModalQuickDocSearch() {
  const q = document.getElementById('modalDocSearchInput').value.trim().toLowerCase();
  const d = state.modalDraft;
  const linkedIds = new Set((d.docs || []).map(l => l.doc_id));
  const candidates = state.giobbyDocs.filter(doc => {
    if (doc.sede_code !== d.sede_code || linkedIds.has(doc.id) || isDocActivelyLinkedElsewhere(doc.id, d.id)) return false;
    return docMatchesSearch(doc, q);
  });

  const box = document.getElementById('modalDocSearchResults');
  box.innerHTML = candidates.length
    ? candidates
        .slice(0, 10)
        .map(doc => {
          const extraAddr = [doc.dest_address, doc.dest_city].filter(Boolean).join(', ');
          return `<div class="giobby-doc-row">
            <span>
              <strong>${doc.doc_type}</strong> <a class="code-link" data-doc-id="${doc.id}">${doc.doc_number} ↗</a> · ${doc.contact_name}
              ${extraAddr ? `<span class="muted-text" style="font-size:10.5px;"> · 📍 ${extraAddr}</span>` : ''}
              ${doc.reference ? `<span class="muted-text" style="font-size:10.5px;"> (Rif: ${doc.reference})</span>` : ''}
            </span>
            <button class="btn btn-primary btn-xs" data-quick-link="${doc.id}">+ Collega</button>
          </div>`;
        })
        .join('')
    : '<div class="muted-text">Nessun documento libero disponibile.</div>';

  box.querySelectorAll('[data-quick-link]').forEach(btn => {
    btn.addEventListener('click', async e => {
      const qDocId = e.target.dataset.quickLink;
      if (!Array.isArray(d.docs)) d.docs = [];
      if (!d.docs.some(l => l.doc_id === qDocId)) {
        d.docs.push({ doc_id: qDocId, link_source: 'manual', link_status: 'active' });
      }
      const qDoc = getDoc(qDocId);
      if (qDoc && qDoc.doc_type === 'FTV' && qDoc.has_intsal) {
        d.operational_status = 'history';
        d.manual_operational_status = 'history';
        d.association_status = 'manual_ok';
        d.queue_reason = null;
        showToast(`Fattura di Saldo ${qDoc.doc_number} collegata: commessa archiviata in Storico.`);
      } else if (qDoc && qDoc.doc_type === 'OC' && d.operational_status === 'to_verify') {
        d.operational_status = 'active';
        d.manual_operational_status = 'active';
        d.association_status = 'manual_ok';
        d.queue_reason = null;
        showToast(`OC ${qDoc.doc_number} collegato: commessa passata in Attive.`);
      }
      if (qDoc && (qDoc.doc_type === 'EM' || qDoc.doc_type === 'OF')) {
        syncCommessaMaterialsWithEm(d);
      }

      // Aggiorna l'oggetto commessa originale in memoria e su server immediatamente
      const orig = state.commesse.find(c => c.id === d.id);
      if (orig) {
        orig.docs = clone(d.docs);
        orig.operational_status = d.operational_status;
        orig.manual_operational_status = d.manual_operational_status;
        orig.association_status = d.association_status;
        orig.queue_reason = d.queue_reason;
        syncCommessaMaterialsWithEm(orig);
      }

      if (state.dataMode === 'genesy_live') {
        try {
          const res = await apiFetch('/api/commesse/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(d)
          });
          const saveRes = await res.json();
          if (saveRes.ok && saveRes.commessa && orig) {
            Object.assign(orig, saveRes.commessa);
          }
        } catch (err) {
          console.error('Errore salvataggio associazione manuale:', err);
        }
      } else {
        saveDemoState();
      }

      renderModalContent();
      renderModalQuickDocSearch();
      renderDashboardTable();
    });
  });
}

async function loadInitialData() {
  try {
    const res = await apiFetch('/api/commesse');
    if (res.status === 401) return;
    if (res.ok) {
      const data = await res.json();
      if (data.auth) {
        applyAuthIdentity(data.auth);
      }
      if (data.mode === 'genesy_live' && Array.isArray(data.commesse)) {
        state.dataMode = 'genesy_live';
        state.giobbyDocs = data.giobbyDocs || [];
        state.giacenza26Stock = data.giacenza26Stock || [];
        state.italwoodStock = data.italwoodStock || [];
        state.commesse = data.commesse;
        state.commesse.forEach(c => syncCommessaMaterialsWithEm(c));
        state.warehouseValuations =
          data.warehouseValuations && typeof data.warehouseValuations === 'object' ? data.warehouseValuations : {};
        state.warehouseExclusions =
          data.warehouseExclusions && typeof data.warehouseExclusions === 'object' ? data.warehouseExclusions : {};
        state.memos = data.memos || [];
        state.auditLog = data.auditLog || [];
        state.magazzinoFilters.asOfDate = getMagazzinoDefaultDate();
        updateModeBanner(data.lastSyncAt);
        syncAgentSelectOptions();
        return;
      }
    }
  } catch (_) {}
  // Non commutare silenziosamente in modalità demo fittizia su errori temporanei di rete/403
  if (state.dataMode === 'genesy_live' && state.commesse.length > 0) {
    return;
  }
  const pill = document.getElementById('modeBadgePill');
  const txt = document.getElementById('modeBannerText');
  if (pill) {
    pill.textContent = 'CONNESSIONE NON DISPONIBILE';
    pill.style.background = '#dc2626';
  }
  if (txt) {
    txt.textContent = 'Impossibile caricare i dati reali dal server. Verifica la connessione o i permessi e riprova.';
  }
}

function updateModeBanner(lastSyncAt) {
  const pill = document.getElementById('modeBadgePill');
  const txt = document.getElementById('modeBannerText');
  if (state.dataMode === 'genesy_live') {
    pill.textContent = 'DATI REALI · GENESY & GIOBBY';
    pill.style.background = '#16a34a';
    txt.innerHTML = `Collegamento attivo: <strong>${state.commesse.length} commesse</strong> da Genesy PR e <strong>${state.giobbyDocs.length} documenti Giobby</strong>${lastSyncAt ? ` · Sincronizzato: ${lastSyncAt.slice(0, 16).replace('T', ' ')}` : ''}`;
  } else {
    pill.textContent = 'ARCHIVIO LOCALE';
    pill.style.background = '#0284c7';
    txt.innerHTML = `Caricate <strong>${state.commesse.length} commesse</strong> dall'archivio locale.`;
  }
}

function syncAgentSelectOptions() {
  const topSel = document.getElementById('agentViewSelect');
  const toolbarSel = document.getElementById('agentFilter');
  const current = state.selectedAgent || (state.currentUser !== 'ADMIN' ? state.currentUser : 'ALL');

  const agentCounts = new Map();
  for (const c of state.commesse) {
    if (c.agent_name) {
      agentCounts.set(c.agent_name, (agentCounts.get(c.agent_name) || 0) + 1);
    }
  }
  const agents = Array.from(agentCounts.keys()).sort();

  if (toolbarSel) {
    toolbarSel.innerHTML = '<option value="ALL">Tutti gli agenti</option>' +
      agents.map(a => `<option value="${a}">Agente: ${a} (${agentCounts.get(a)})</option>`).join('');
    if (state.authRole === 'AGENT' && state.currentUser !== 'ADMIN') {
      if (!agents.includes(state.currentUser)) {
        const opt = document.createElement('option');
        opt.value = state.currentUser;
        opt.textContent = `Agente: ${state.currentUser} (0)`;
        toolbarSel.appendChild(opt);
      }
      toolbarSel.value = state.currentUser;
      toolbarSel.disabled = true;
    } else {
      toolbarSel.disabled = false;
      toolbarSel.value = current;
    }
  }

  if (topSel) {
    topSel.innerHTML = '<option value="ADMIN">Admin / Operatore (Tutti)</option>' +
      agents.map(a => `<option value="${a}">Agente: ${a}</option>`).join('');
    if (state.authRole === 'AGENT' && state.currentUser !== 'ADMIN') {
      if (!agents.includes(state.currentUser)) {
        const opt = document.createElement('option');
        opt.value = state.currentUser;
        opt.textContent = `Agente: ${state.currentUser}`;
        topSel.appendChild(opt);
      }
      topSel.value = state.currentUser;
      topSel.disabled = true;
    } else {
      topSel.disabled = false;
      topSel.value = current === 'ALL' ? 'ADMIN' : current;
    }
  }
}

function syncSupplierSelectOptions() {
  const sel = document.getElementById('supplierFilter');
  if (!sel) return;
  const current = state.selectedSupplier || 'ALL';

  const supplierMap = new Map();
  const baseList = getVisibleCommesse();
  for (const c of baseList) {
    const sups = getCommessaSuppliers(c);
    const countedInThisCommessa = new Set();
    for (const s of sups) {
      const upper = s.trim().toUpperCase();
      if (countedInThisCommessa.has(upper)) continue;
      countedInThisCommessa.add(upper);

      if (!supplierMap.has(upper)) {
        supplierMap.set(upper, { label: s.trim(), count: 0 });
      }
      supplierMap.get(upper).count++;
    }
  }

  const sortedSuppliers = Array.from(supplierMap.entries())
    .map(([upper, data]) => ({ key: upper, label: data.label, count: data.count }))
    .sort((a, b) => a.label.localeCompare(b.label, 'it', { sensitivity: 'base' }));

  const currentUpper = current === 'ALL' ? 'ALL' : current.trim().toUpperCase();

  sel.innerHTML = '<option value="ALL">Tutti i fornitori</option>' +
    sortedSuppliers.map(s => `<option value="${escapeHtml(s.key)}">${escapeHtml(s.label)} (${s.count})</option>`).join('');

  if (currentUpper !== 'ALL') {
    if (!sortedSuppliers.some(s => s.key === currentUpper)) {
      const opt = document.createElement('option');
      opt.value = currentUpper;
      opt.textContent = `${current} (0)`;
      sel.appendChild(opt);
    }
    sel.value = currentUpper;
  } else {
    sel.value = 'ALL';
  }

  sel.style.borderColor = sel.value !== 'ALL' ? '#2563eb' : '';
  sel.style.background = sel.value !== 'ALL' ? '#eff6ff' : '';
  sel.style.fontWeight = sel.value !== 'ALL' ? '600' : '';
}

async function runGenesyImport() {
  const btn = document.getElementById('simulateSyncBtn');
  btn.disabled = true;
  btn.textContent = '⏳ Importazione Genesy...';
  try {
    const res = await apiFetch('/api/sync/genesy', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    state.dataMode = 'genesy_live';
    state.commesse = data.commesse;
    state.commesse.forEach(c => syncCommessaMaterialsWithEm(c));
    updateModeBanner(data.lastSyncAt);
    syncAgentSelectOptions();
    renderAll();
    showToast(`Importati ${data.stats.total_closed_genesy} ordini chiusi (${data.stats.created} nuovi, ${data.stats.updated} aggiornati, ${data.stats.duplicate_codes} codici duplicati).`);
  } catch (err) {
    showToast(`Importazione Genesy: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '↻ Importa Chiusi Genesy';
  }
}

async function runGiobbySync() {
  const btn = document.getElementById('syncGiobbyBtn');
  const barWrap = document.getElementById('giobbyProgressBar');
  const barText = document.getElementById('giobbyProgressText');
  const barPct = document.getElementById('giobbyProgressPct');
  const barFill = document.getElementById('giobbyProgressFill');
  const updateBar = (pct, label) => {
    const safePct = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    if (barFill) barFill.style.width = `${safePct}%`;
    if (barPct) barPct.textContent = `${safePct}%`;
    if (barText && label) barText.textContent = label;
  };

  btn.disabled = true;
  btn.textContent = '⏳ Sync Giobby...';
  if (barWrap) {
    barWrap.classList.remove('hidden');
    updateBar(2, 'Avvio sincronizzazione Giobby...');
  }

  let pollTimer = setInterval(async () => {
    try {
      const sRes = await apiFetch('/api/sync/giobby/status');
      if (!sRes.ok) return;
      const sData = await sRes.json();
      if (sData?.ok && sData.active) {
        updateBar(sData.pct, sData.label || 'Sincronizzazione in corso...');
      }
    } catch (_) {}
  }, 450);

  try {
    const res = await apiFetch('/api/sync/giobby', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    updateBar(100, 'Sincronizzazione completata');
    state.commesse = data.commesse;
    state.giobbyDocs = data.giobbyDocs || [];
    state.commesse.forEach(c => syncCommessaMaterialsWithEm(c));
    renderAll();

    const ms = data.matchStats || {};
    const bt = ms.by_type || {};
    const warnings = Array.isArray(data.syncWarnings) ? data.syncWarnings : [];
    const syncTime = data.lastGiobbySyncAt ? new Date(data.lastGiobbySyncAt).toLocaleString('it-IT') : 'adesso';
    const countsLine = `• Documenti scaricati: ${ms.total_giobby_docs ?? state.giobbyDocs.length} (OC: ${bt.OC ?? '-'}, OF: ${bt.OF ?? '-'}, EM: ${bt.EM ?? '-'}, DDT: ${bt.DDT ?? '-'}, FTV: ${bt.FTV ?? '-'})\n• Abbinati: ${ms.auto_linked ?? 0} · Ambigui in coda: ${ms.ambiguous_blocked ?? 0}\n• Aggiornato: ${syncTime}`;

    showToast(`Giobby sync: ${ms.total_giobby_docs ?? 0} doc · ${ms.auto_linked ?? 0} abbinati · ${ms.ambiguous_blocked ?? 0} ambigui in coda.`);

    if (warnings.length > 0) {
      alert(
        `⚠️ Sincronizzazione Giobby completata CON AVVISI:\n\n${warnings.map(w => `- ${w}`).join('\n')}\n\n${countsLine}\n\nIndicazioni:\n• Se compare "elenco troncato", alcuni documenti potrebbero mancare perché è stato raggiunto il limite pagine.\n• Se compaiono "errori rete" o "richieste fallite", riprova la sync tra qualche secondo.`
      );
    } else {
      alert(
        `✅ Sincronizzazione Giobby (Parquet Romagna) completata!\n\n${countsLine}\n\nIndicazioni:\n• Tutti gli elenchi (OC, OF, EM, DDT, FTV) sono stati scaricati senza troncamenti né errori di rete.\n• Eventuali documenti "Ambigui in coda" vanno verificati manualmente nella scheda della commessa.`
      );
    }
  } catch (err) {
    showToast(`Sync Giobby: ${err.message}`);
    alert(`❌ Errore durante la sincronizzazione Giobby:\n${err.message}\n\nIndicazioni:\n• Verifica che il server locale sia avviato e che GIOBBY_USER / GIOBBY_PASSWORD siano configurati in .env.local.\n• Se una sync automatica era già in corso, attendi qualche secondo e riprova.`);
  } finally {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (barWrap) barWrap.classList.add('hidden');
    btn.disabled = false;
    btn.textContent = '↻ Sync Giobby';
  }
}

async function saveModalDraft() {
  const d = state.modalDraft;
  if (!d) return;
  d.operational_notes = document.getElementById('modalNotesInput').value;

  // Quando si salva il modale con elenco lavorazioni e prodotti, togli l'evidenziazione di commessa nuova
  const wasNew = Boolean(d.is_new);
  d.is_new = false;
  d.reviewed = true;
  d.reviewed_at = new Date().toISOString();

  const idx = state.commesse.findIndex(c => c.id === d.id);
  if (idx === -1) return;

  const errBox = document.getElementById('modalErrorBox');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }

  const saveBtn = document.getElementById('modalSaveBtn');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Salvataggio...';
  }

  if (state.dataMode === 'genesy_live') {
    try {
      const res = await apiFetch('/api/commesse/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(d)
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.commesse[idx] = data.commessa;
      closeCommessaModal();
      renderAll();
      showToast(`Modifiche salvate con successo per ${d.quote_code} (v${data.commessa.version})${wasNew ? ' — commessa revisionata' : ''}.`);
    } catch (err) {
      if (errBox) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
      showToast(`Errore salvataggio: ${err.message}`, true);
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Salva modifiche';
      }
    }
    return;
  }

  d.version = (Number(d.version) || 1) + 1;
  state.commesse[idx] = d;
  saveDemoState();
  closeCommessaModal();
  renderAll();
  showToast(`Salvate modifiche locali per ${d.quote_code} (v${d.version})${wasNew ? ' — commessa revisionata' : ''}.`);
  if (saveBtn) {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Salva modifiche';
  }
}

// ---------------- Vista DDT Uscita ----------------
function renderDdtView() {
  const q = (state.searchQuery || '').trim().toLowerCase();
  const rows = [];
  getVisibleCommesse().forEach(c => {
    getCommessaDocs(c, 'DDT').forEach(({ doc }) => {
      if (q) {
        const hay = [
          doc.doc_number || '',
          c.client_name || '',
          c.quote_code || '',
          doc.reference || '',
          doc.doc_date || '',
          c.agent_name || ''
        ].join(' ');
        if (!matchesSearchTokens(hay, q)) return;
      }
      rows.push({ c, doc });
    });
  });
  document.getElementById('ddtTableBody').innerHTML = rows.length
    ? rows
        .map(
          ({ c, doc }) => `<tr>
          <td><a class="ddt-link" data-doc-id="${doc.id}">DDT ${doc.doc_number} ↗</a></td>
          <td>${formatDateIt(doc.doc_date)}</td>
          <td><strong class="client-name-cell">${(c.client_name || '').toUpperCase()}</strong></td>
          <td><strong>${c.quote_code}</strong></td>
          <td>${doc.reference || '—'}</td>
          <td>${c.operational_status === 'history' ? 'Storico (evasa)' : 'Attiva'}</td>
        </tr>`
        )
        .join('')
    : `<tr><td colspan="6" class="empty-state">${q ? `Nessun DDT corrispondente alla ricerca "${escapeHtml(state.searchQuery)}".` : 'Nessun DDT per la vista/sede corrente.'}</td></tr>`;
}

// ---------------- Vista Dedicata: Giacenza Magazzino (EM senza DDT) ----------------
function getMagazzinoFilteredContext() {
  const f = state.magazzinoFilters;
  const fromDate = (f.fromDate || '').trim();
  const asOfDate = f.asOfDate || getMagazzinoDefaultDate();
  const visible = getVisibleCommesse();
  const allItemsAtDate = extractWarehouseArticles(visible, state.giobbyDocs, {
    fromDate: fromDate || null,
    asOfDate,
    warehouseValuations: state.warehouseValuations,
    warehouseExclusions: state.warehouseExclusions,
    includeExcluded: f.showExcluded === true
  });

  const supplierMap = new Map();
  const catMap = new Map();
  const prodMap = new Map();
  const clientMap = new Map();

  for (const item of allItemsAtDate) {
    // Fornitori
    if (!supplierMap.has(item.supplier_key)) {
      supplierMap.set(item.supplier_key, { key: item.supplier_key, label: item.supplier, count: 0 });
    }
    const sEntry = supplierMap.get(item.supplier_key);
    sEntry.count++;
    if (item.supplier === item.supplier.toUpperCase()) sEntry.label = item.supplier;

    // Categorie prodotto
    if (!catMap.has(item.category_key)) {
      catMap.set(item.category_key, { key: item.category_key, label: item.category_label, count: 0 });
    }
    catMap.get(item.category_key).count++;

    // Singoli prodotti
    if (!prodMap.has(item.product_key)) {
      const baseLabel = item.item_code ? `[${item.item_code}] ${item.description}` : item.description;
      prodMap.set(item.product_key, {
        key: item.product_key,
        label: baseLabel.length > 68 ? baseLabel.slice(0, 65) + '...' : baseLabel,
        fullLabel: baseLabel,
        count: 0
      });
    }
    prodMap.get(item.product_key).count++;

    // Clienti
    const cKey = (item.client_name || '—').trim().toUpperCase();
    if (!clientMap.has(cKey)) {
      clientMap.set(cKey, { key: cKey, label: item.client_name || '—', codes: new Set(), count: 0 });
    }
    const cEntry = clientMap.get(cKey);
    if (item.quote_code) cEntry.codes.add(item.quote_code);
    cEntry.count++;
  }

  // Verifica che i filtri selezionati siano ancora validi per la data corrente
  if (f.supplier !== 'ALL' && !supplierMap.has(f.supplier)) f.supplier = 'ALL';
  if (f.client !== 'ALL' && !clientMap.has(f.client)) f.client = 'ALL';
  if (f.product !== 'ALL') {
    if (f.product.startsWith('CAT:') && !catMap.has(f.product.slice(4))) f.product = 'ALL';
    else if (f.product.startsWith('PROD:') && !prodMap.has(f.product.slice(5))) f.product = 'ALL';
  }

  const q = (f.search || '').trim().toLowerCase();
  const filteredItems = allItemsAtDate.filter(item => {
    if (f.supplier !== 'ALL' && item.supplier_key !== f.supplier) return false;
    if (f.product !== 'ALL') {
      if (f.product.startsWith('CAT:') && item.category_key !== f.product.slice(4)) return false;
      if (f.product.startsWith('PROD:') && item.product_key !== f.product.slice(5)) return false;
    }
    if (f.client !== 'ALL' && (item.client_name || '—').trim().toUpperCase() !== f.client) return false;
    if (f.valuation === 'VALUED') {
      const hasVal = item.total_price !== null && item.total_price !== undefined;
      if (!hasVal) return false;
    } else if (f.valuation === 'UNVALUED') {
      const hasVal = item.total_price !== null && item.total_price !== undefined;
      if (hasVal) return false;
    }
    if (q) {
      const hay = [
        item.quote_code,
        item.client_name,
        item.agent_name,
        item.supplier,
        item.em_number,
        item.of_refs,
        item.oc_refs,
        item.item_code,
        item.description,
        item.category_label,
        item.notes,
        item.invoice_number || ''
      ].join(' ');
      if (!matchesSearchTokens(hay, q)) return false;
    }
    return true;
  });

  const dir = f.sortDir === 'asc' ? 1 : -1;
  filteredItems.sort((a, b) => {
    if (f.sortBy === 'qty') {
      return ((a.qty ?? -1) - (b.qty ?? -1)) * dir;
    }
    if (f.sortBy === 'total_price') {
      return ((a.total_price ?? -1) - (b.total_price ?? -1)) * dir;
    }
    if (f.sortBy === 'supplier') {
      return a.supplier.localeCompare(b.supplier) * dir;
    }
    if (f.sortBy === 'description') {
      return a.description.localeCompare(b.description) * dir;
    }
    if (f.sortBy === 'client_name') {
      return compareClientsBySurname(a.client_name, b.client_name) * dir;
    }
    if (f.sortBy === 'deadline_date') {
      return (a.deadline_date || '9999-12-31').localeCompare(b.deadline_date || '9999-12-31') * dir;
    }
    // Default: em_date
    const cmp = (a.em_date || '').localeCompare(b.em_date || '');
    if (cmp !== 0) return cmp * dir;
    return a.quote_code.localeCompare(b.quote_code);
  });

  const commessaById = new Map(visible.map(c => [c.id, c]));
  const filteredCommessaIds = Array.from(new Set(filteredItems.map(i => i.commessa_id)));
  const filteredCommesse = filteredCommessaIds.map(id => commessaById.get(id)).filter(Boolean);

  const filterParts = [];
  if (fromDate) {
    filterParts.push(`Periodo: Dal ${formatDateIt(fromDate)} al ${formatDateIt(asOfDate)}`);
  } else if (asOfDate < getMagazzinoDefaultDate()) {
    filterParts.push(`Giacenza al: ${formatDateIt(asOfDate)}`);
  }
  if (f.supplier !== 'ALL') filterParts.push(`Fornitore: ${supplierMap.get(f.supplier)?.label || f.supplier}`);
  if (f.product !== 'ALL') {
    if (f.product.startsWith('CAT:')) filterParts.push(`Categoria: ${catMap.get(f.product.slice(4))?.label || f.product.slice(4)}`);
    else if (f.product.startsWith('PROD:')) filterParts.push(`Prodotto: ${prodMap.get(f.product.slice(5))?.label || f.product.slice(5)}`);
  }
  if (f.client !== 'ALL') filterParts.push(`Cliente: ${clientMap.get(f.client)?.label || f.client}`);
  if (f.valuation === 'VALUED') filterParts.push('Prezzo: Solo Valorizzati');
  else if (f.valuation === 'UNVALUED') filterParts.push('Prezzo: Solo Non Valorizzati');
  if (q) filterParts.push(`Ricerca: "${f.search.trim()}"`);

  return {
    fromDate,
    asOfDate,
    allItemsAtDate,
    filteredItems,
    filteredCommesse,
    supplierMap,
    catMap,
    prodMap,
    clientMap,
    filterSummary: filterParts.join(' · ')
  };
}

function renderMagazzinoView() {
  const ctx = getMagazzinoFilteredContext();
  const { fromDate, asOfDate, filteredItems, filteredCommesse, supplierMap, catMap, prodMap, clientMap } = ctx;
  const f = state.magazzinoFilters;
  const refToday = getMagazzinoDefaultDate();

  const subEl = document.getElementById('magViewSubtitle');
  if (subEl) {
    if (fromDate) {
      subEl.innerHTML = `Giacenza nel periodo dal <strong>${formatDateIt(fromDate)}</strong> al <strong>${formatDateIt(asOfDate)}</strong>: materiali entrati con Entrata Merce (EM) ed ancora presenti o usciti con DDT durante l'intervallo.`;
    } else {
      const isHistorical = asOfDate < refToday;
      subEl.innerHTML = isHistorical
        ? `Situazione storica della giacenza al <strong>${formatDateIt(asOfDate)}</strong> (materiali con EM entro tale data e nessun DDT di uscita fino al ${formatDateIt(asOfDate)}).`
        : `Situazione aggiornata al <strong>${formatDateIt(asOfDate)}</strong>: materiali entrati con Entrata Merce e non ancora usciti con DDT.`;
    }
  }

  const fromDateInp = document.getElementById('magFromDateInput');
  if (fromDateInp && fromDateInp.value !== (f.fromDate || '')) fromDateInp.value = f.fromDate || '';

  const dateInp = document.getElementById('magAsOfDateInput');
  if (dateInp && dateInp.value !== asOfDate) dateInp.value = asOfDate;

  const supSel = document.getElementById('magSupplierFilter');
  if (supSel) {
    const suppliers = Array.from(supplierMap.values()).sort((a, b) => a.label.localeCompare(b.label));
    supSel.innerHTML =
      `<option value="ALL">Tutti i fornitori (${suppliers.length})</option>` +
      suppliers.map(s => `<option value="${escapeHtml(s.key)}">${escapeHtml(s.label)} (${s.count})</option>`).join('');
    supSel.value = f.supplier;
  }

  const prodSel = document.getElementById('magProductFilter');
  if (prodSel) {
    const cats = Array.from(catMap.values()).sort((a, b) => a.label.localeCompare(b.label));
    const prods = Array.from(prodMap.values()).sort((a, b) => a.label.localeCompare(b.label));
    prodSel.innerHTML =
      `<option value="ALL">Tutti i prodotti e categorie (${ctx.allItemsAtDate.length})</option>` +
      `<optgroup label="Categorie Merceologiche">` +
      cats.map(c => `<option value="CAT:${escapeHtml(c.key)}">${escapeHtml(c.label)} (${c.count})</option>`).join('') +
      `</optgroup>` +
      `<optgroup label="Singoli Prodotti in Giacenza">` +
      prods.map(p => `<option value="PROD:${escapeHtml(p.key)}" title="${escapeHtml(p.fullLabel)}">${escapeHtml(p.label)} (${p.count})</option>`).join('') +
      `</optgroup>`;
    prodSel.value = f.product;
  }

  const cliSel = document.getElementById('magClientFilter');
  if (cliSel) {
    const clients = Array.from(clientMap.values()).sort((a, b) => a.label.localeCompare(b.label));
    cliSel.innerHTML =
      `<option value="ALL">Tutti i clienti (${clients.length})</option>` +
      clients
        .map(c => {
          const codesStr = Array.from(c.codes).join(', ');
          return `<option value="${escapeHtml(c.key)}">${escapeHtml(c.label)}${codesStr ? ` [${codesStr}]` : ''} (${c.count})</option>`;
        })
        .join('');
    cliSel.value = f.client;
  }

  const valSel = document.getElementById('magValuationFilter');
  if (valSel) {
    const totalCount = ctx.allItemsAtDate.length;
    const valuedCount = ctx.allItemsAtDate.filter(i => i.total_price !== null && i.total_price !== undefined).length;
    const unvaluedCount = totalCount - valuedCount;
    valSel.innerHTML =
      `<option value="ALL">Tutti gli stati prezzo (${totalCount})</option>` +
      `<option value="VALUED">💶 Solo Valorizzati (${valuedCount})</option>` +
      `<option value="UNVALUED">⏳ Solo Non Valorizzati (${unvaluedCount})</option>`;
    valSel.value = f.valuation || 'ALL';
  }

  const searchInp = document.getElementById('magSearchInput');
  if (searchInp && searchInp.value !== f.search) searchInp.value = f.search;
  const globInp = document.getElementById('globalSearchInput');
  if (globInp && globInp.value !== (f.search || '')) globInp.value = f.search || '';
  const globClearBtn = document.getElementById('clearGlobalSearchBtn');
  if (globClearBtn) globClearBtn.classList.toggle('hidden', !(f.search || '').trim());

  // Aggiorna indicatori di ordinamento colonne
  document.querySelectorAll('[data-mag-sort]').forEach(th => {
    const icon = th.querySelector('.mag-sort-ico');
    if (!icon) return;
    if (th.dataset.magSort === f.sortBy) {
      icon.textContent = f.sortDir === 'asc' ? '▲' : '▼';
      icon.style.opacity = '1';
    } else {
      icon.textContent = '⇅';
      icon.style.opacity = '0.55';
    }
  });

  // Aggiorna KPI Magazzino
  const totalsByUom = summarizeWarehouseTotalsByUom(filteredItems);
  const valSummary = summarizeWarehouseValuation(filteredItems);
  const uniqueSuppliersInResult = new Set(filteredItems.map(i => i.supplier_key)).size;
  document.getElementById('magKpiItemsCount').textContent = filteredItems.length;
  document.getElementById('magKpiCommesseCount').textContent = filteredCommesse.length;
  document.getElementById('magKpiSuppliersCount').textContent = uniqueSuppliersInResult;
  const valTotalEl = document.getElementById('magKpiTotalValueEur');
  const valRatioEl = document.getElementById('magKpiValuedRatio');
  if (valTotalEl) valTotalEl.textContent = formatEur(valSummary.totalValueEur);
  if (valRatioEl) {
    valRatioEl.textContent =
      valSummary.totalCount > 0 ? `${valSummary.valuedCount} di ${valSummary.totalCount} valorizzati` : '0 valorizzati';
  }

  const tbody = document.getElementById('magazzinoTbody');
  const tfoot = document.getElementById('magazzinoTfoot');
  const emptyEl = document.getElementById('emptyMagazzinoState');

  if (filteredItems.length === 0) {
    tbody.innerHTML = '';
    if (tfoot) tfoot.innerHTML = '';
    emptyEl?.classList.remove('hidden');
    return;
  }
  emptyEl?.classList.add('hidden');

  const itemByKey = new Map(filteredItems.map(i => [i.valuation_key, i]));

  tbody.innerHTML = filteredItems
    .map(item => {
      const daysInStock = item.em_date ? daysDiff(asOfDate, item.em_date) : null;
      const daysLabel = daysInStock !== null && daysInStock >= 0
        ? `<div class="sub-meta">${daysInStock === 0 ? 'Entrata oggi' : `Da ${daysInStock} gg in mag.`}</div>`
        : '';
      const emLink = item.em_doc_id
        ? `<a class="em-chip" data-doc-id="${escapeHtml(item.em_doc_id)}" title="Anteprima Entrata Merce e apri su Giobby Web">EM ${escapeHtml(item.em_number || '—')} ↗</a>`
        : `<span class="badge badge-ready">EM ${escapeHtml(item.em_number || '—')}</span>`;
      const ofTxt = item.of_refs ? `<div class="sub-meta">Rif. OF: ${escapeHtml(item.of_refs)}</div>` : '';
      const ocTxt = item.oc_refs ? ` · OC ${escapeHtml(item.oc_refs)}` : '';
      const qtyTxt = item.qty !== null ? `${formatQty(item.qty)} <small>${escapeHtml(item.uom || '')}</small>` : '—';
      const laterDdtHtml = item.later_ddts && item.later_ddts.length
        ? `<div class="mag-later-ddt" title="Uscito dal magazzino dopo la data selezionata">Uscito il ${item.later_ddts.map(d => `${formatDateIt(d.doc_date)} (DDT ${escapeHtml(d.doc_number)})`).join(', ')}</div>`
        : `<span class="badge badge-ready">📦 In magazzino</span>`;

      const hasVal = item.total_price !== null && item.total_price !== undefined;
      const unitPriceStr =
        item.unit_price !== null && item.unit_price !== undefined
          ? `${Number(item.unit_price).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} €/${escapeHtml(item.uom || 'UM')}`
          : '';
      const discountHint =
        item.unit_price_list !== null && item.discount_pct
          ? ` <small>(list. ${formatEur(item.unit_price_list)} -${formatQty(item.discount_pct)}%)</small>`
          : '';
      const invoiceHint = item.invoice_number
        ? `<div class="mag-price-sub">📄 Fatt. ${escapeHtml(item.invoice_number)}${item.invoice_date ? ` del ${formatDateIt(item.invoice_date)}` : ''}</div>`
        : '';

      const excludeBtnHtml = item.is_excluded
        ? `<button type="button" class="mag-unexclude-btn" data-unexclude-key="${escapeHtml(item.valuation_key)}" title="Ripristina questa riga in giacenza">↺ Ripristina</button>`
        : `<button type="button" class="mag-exclude-btn" data-exclude-key="${escapeHtml(item.valuation_key)}" title="Escludi questa riga non conforme dalla giacenza magazzino">✕ Escludi</button>`;

      const cleanDiscount = discountHint.replace(/<\/?small>/g, '').trim();
      const invoiceLabel = item.invoice_number
        ? `Fatt. ${item.invoice_number}${item.invoice_date ? ` del ${formatDateIt(item.invoice_date)}` : ''}`
        : '';

      const articleText = item.description || '—';
      const refParts = [
        item.item_code ? item.item_code : '',
        item.client_name ? `${item.client_name} (${item.quote_code || ''})` : item.quote_code || '',
        item.of_refs ? `OF ${item.of_refs}` : '',
        item.em_number ? `EM ${item.em_number}` : '',
        item.oc_refs ? `OC ${item.oc_refs}` : ''
      ].filter(Boolean);
      const visibleRef = refParts.join(' · ');

      const valCellHtml = hasVal
        ? `<div class="mag-val-trigger-wrap js-mag-val-popover-trigger"
                tabindex="0"
                role="button"
                aria-label="Dettaglio valorizzazione: ${escapeHtml(formatEur(item.total_price))}"
                data-total="${escapeHtml(formatEur(item.total_price))}"
                data-article="${escapeHtml(articleText)}"
                data-ref="${escapeHtml(visibleRef)}"
                data-unit-price="${escapeHtml(unitPriceStr)}"
                data-discount="${escapeHtml(cleanDiscount)}"
                data-invoice="${escapeHtml(invoiceLabel)}"
                data-invoice-number="${escapeHtml(item.invoice_number || '')}"
                data-invoice-date="${escapeHtml(item.invoice_date || '')}"
                data-supplier="${escapeHtml(item.supplier || '')}"
                data-qty="${escapeHtml(item.qty !== null ? `${formatQty(item.qty)} ${item.uom || ''}` : '')}"
                data-source="${escapeHtml(item.valuation_source || '')}">
             <div class="mag-price-main mag-price-interactive">
               ${formatEur(item.total_price)}
               <span class="mag-price-info-cue" title="Passa il mouse per il dettaglio">ℹ️</span>
             </div>
           </div>
           <div class="mag-price-actions">
             <button type="button" class="mag-price-btn" data-val-key="${escapeHtml(item.valuation_key)}" title="Modifica prezzo o riferimento fattura">✏️ Modifica</button>
             ${excludeBtnHtml}
           </div>`
        : `<div class="sub-meta">Non valorizzato</div>
           <div class="mag-price-actions">
             <button type="button" class="mag-price-btn mag-price-btn-missing" data-val-key="${escapeHtml(item.valuation_key)}" title="Inserisci manualmente il prezzo di acquisto">✏️ Valorizza</button>
             ${excludeBtnHtml}
           </div>`;

      let deadlineCls = '';
      if (item.deadline_date) {
        const diff = daysDiff(item.deadline_date, refToday);
        if (diff < 0) deadlineCls = 'deadline-overdue';
        else if (diff <= 3) deadlineCls = 'deadline-soon';
      }

      return `<tr>
        <td>
          <div>${emLink}</div>
          <div class="sub-meta">Data EM: <strong>${formatDateIt(item.em_date)}</strong></div>
          ${daysLabel}
        </td>
        <td>
          <strong>${escapeHtml(item.supplier)}</strong>
          ${ofTxt}
        </td>
        <td>
          ${item.item_code ? `<div class="sub-meta" style="font-family:var(--mono);margin:0;">${escapeHtml(item.item_code)}</div>` : ''}
          <strong>${escapeHtml(item.description || '—')}</strong>
          <div><span class="mag-cat-badge">${escapeHtml(item.category_label)}</span></div>
          ${item.notes ? `<div class="sub-meta" style="color:#1d4ed8;">📝 ${escapeHtml(item.notes)}</div>` : ''}
        </td>
        <td class="mag-qty-cell">${qtyTxt}</td>
        <td class="mag-val-cell">${valCellHtml}</td>
        <td>
          <strong class="client-name-cell" data-open-id="${escapeHtml(item.commessa_id)}" style="cursor:pointer;" title="Apri scheda commessa">${escapeHtml((item.client_name || '').toUpperCase())}</strong>
          <div class="sub-meta">
            <button type="button" class="code-link" data-open-id="${escapeHtml(item.commessa_id)}" title="Apri scheda commessa">${escapeHtml(item.quote_code)}</button>${ocTxt}
          </div>
          <div class="sub-meta">Agente: ${escapeHtml(item.agent_name)}</div>
          ${(() => {
            const targetC = state.commesse.find(x => x.id === item.commessa_id);
            const discs = targetC ? getCommessaDocDiscrepancies(targetC) : [];
            const docDisc = discs.find(d => d.docId === item.em_doc_id || d.docNumber === item.em_number);
            return docDisc ? `<div style="margin-top:3px;"><span class="badge" style="font-size:10px;background:#fffbeb;color:#92400e;border:1px solid #fde68a;" title="Documento promiscuo fornitore: ${escapeHtml(docDisc.details)}">⚠️ Doc promiscuo</span></div>` : '';
          })()}
        </td>
        <td>
          <div><span class="deadline-pill ${deadlineCls}">${formatDateIt(item.deadline_date)}</span></div>
          <div style="margin-top:4px;">${laterDdtHtml}</div>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-open-id]').forEach(btn => {
    btn.addEventListener('click', () => openCommessaModal(btn.dataset.openId));
  });

  tbody.querySelectorAll('[data-val-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetItem = itemByKey.get(btn.dataset.valKey);
      if (targetItem) openManualValuationModal(targetItem);
    });
  });

  tbody.querySelectorAll('[data-exclude-key]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetItem = itemByKey.get(btn.dataset.excludeKey);
      if (!targetItem) return;
      const desc = targetItem.description || targetItem.item_code || 'questa riga';
      if (!confirm(`Sei sicuro di voler escludere "${desc}" dalla giacenza di magazzino?`)) return;
      try {
        btn.disabled = true;
        const res = await apiFetch('/api/warehouse/save-valuations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ excludeKey: targetItem.valuation_key })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        state.warehouseExclusions = data.warehouseExclusions || state.warehouseExclusions;
        showToast(`Riga "${desc}" esclusa dalla giacenza.`);
        renderMagazzinoView();
      } catch (err) {
        showToast(`Errore esclusione riga: ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  });

  tbody.querySelectorAll('[data-unexclude-key]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetItem = itemByKey.get(btn.dataset.unexcludeKey);
      if (!targetItem) return;
      try {
        btn.disabled = true;
        const res = await apiFetch('/api/warehouse/save-valuations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ excludeKey: targetItem.valuation_key, unexclude: true })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        state.warehouseExclusions = data.warehouseExclusions || state.warehouseExclusions;
        showToast(`Riga ripristinata in giacenza.`);
        renderMagazzinoView();
      } catch (err) {
        showToast(`Errore ripristino riga: ${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  });

  const excludedKeysCount = Object.keys(state.warehouseExclusions || {}).length;
  const toggleExEl = document.getElementById('magToggleExcludedBtn');
  if (toggleExEl) {
    if (excludedKeysCount > 0) {
      toggleExEl.classList.remove('hidden');
      toggleExEl.textContent = state.magazzinoFilters.showExcluded ? `👁️ Nascondi escluse (${excludedKeysCount})` : `🚫 Escluse (${excludedKeysCount})`;
      toggleExEl.style.color = state.magazzinoFilters.showExcluded ? '#0d9488' : '#b91c1c';
    } else {
      toggleExEl.classList.add('hidden');
    }
  }

  if (tfoot) {
    const totalsStr = totalsByUom.length
      ? totalsByUom.map(t => `${formatQty(t.total)} ${escapeHtml(t.uom)}`).join(' &nbsp;·&nbsp; ')
      : '—';
    tfoot.innerHTML = `<tr>
      <td colspan="3">Totali filtrati: <strong>${filteredItems.length} articoli</strong> su <strong>${filteredCommesse.length} commesse</strong> (alla data ${formatDateIt(asOfDate)})</td>
      <td colspan="4">Totali U.M.: <strong>${totalsStr}</strong> &nbsp;·&nbsp; Valore Netto Totale: <strong>${formatEur(valSummary.totalValueEur)}</strong> (${valSummary.valuedCount}/${valSummary.totalCount} art.)</td>
    </tr>`;
  }
}

function closeInvoicePdfModal() {
  state.invoicePdfDraft = null;
  document.getElementById('invoicePdfModalOverlay')?.classList.add('hidden');
}

async function readFileAsBase64(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function handleMagPdfUpload(fileList) {
  const files = Array.from(fileList || []).filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (files.length === 0) {
    showToast('Seleziona o trascina almeno un file PDF (.pdf).');
    return;
  }
  const uploadBtn = document.getElementById('magUploadPdfBtn');
  const origText = uploadBtn ? uploadBtn.textContent : '';
  if (uploadBtn) {
    uploadBtn.disabled = true;
    uploadBtn.textContent = '⏳ Analisi PDF...';
  }
  try {
    const encoded = [];
    for (const f of files) {
      encoded.push({ name: f.name, base64: await readFileAsBase64(f) });
    }
    const res = await apiFetch('/api/invoices/parse-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: encoded })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const results = (data.results || []).map(r => ({
      ...r,
      source_origin: 'user_upload',
      items: (r.items || []).map(it => ({
        ...it,
        selected_valuation_key: it.valuation_key || '',
        apply: Boolean(it.matched && it.valuation_key)
      }))
    }));
    state.invoicePdfDraft = { mode: 'pdf', source_origin: 'user_upload', results };
    renderInvoicePdfModal();
  } catch (err) {
    showToast(`Errore analisi PDF: ${err.message}`);
  } finally {
    if (uploadBtn) {
      uploadBtn.disabled = false;
      uploadBtn.textContent = origText || '📄 Importa Fattura PDF';
    }
  }
}

async function checkPendingDownloadInvoices({ manual = false, autoPrompt = false } = {}) {
  if (state.dataMode !== 'genesy_live' || !state.authPin) return;
  try {
    const res = await apiFetch('/api/invoices/check-downloads');
    if (!res.ok) return;
    const data = await res.json();
    if (!data.ok) return;
    const pending = Array.isArray(data.pendingFiles) ? data.pendingFiles : [];
    state.pendingDownloadInvoices = pending;
    renderMagDownloadsBanner();

    if (pending.length > 0) {
      const newUnprompted = pending.filter(p => !state.autoPromptedDownloadKeys.has(p.download_file_key));
      if (manual || (autoPrompt && newUnprompted.length > 0)) {
        newUnprompted.forEach(p => state.autoPromptedDownloadKeys.add(p.download_file_key));
        openPendingDownloadsModal(pending);
      }
    } else if (manual) {
      showToast('Nessuna nuova fattura PDF fornitore rilevata nella cartella Download.');
    }
  } catch (_) {}
}

function renderMagDownloadsBanner() {
  const banner = document.getElementById('magDownloadsPendingBanner');
  const titleEl = document.getElementById('magDownloadsBannerTitle');
  const subEl = document.getElementById('magDownloadsBannerSub');
  if (!banner) return;

  const count = state.pendingDownloadInvoices.length;
  if (count === 0) {
    banner.classList.add('hidden');
    return;
  }
  const fileNames = state.pendingDownloadInvoices.map(p => p.file_name).join(', ');
  if (titleEl) {
    titleEl.textContent = count === 1
      ? `Rilevata 1 nuova fattura PDF in Download: ${state.pendingDownloadInvoices[0].file_name}`
      : `Rilevate ${count} nuove fatture PDF nella cartella Download`;
  }
  if (subEl) {
    subEl.textContent = `File: ${fileNames}. Clicca per verificare gli abbinamenti ed applicare i prezzi netti.`;
  }
  banner.classList.remove('hidden');
}

function openPendingDownloadsModal(filesToOpen = null) {
  const files = filesToOpen || state.pendingDownloadInvoices;
  if (!files || files.length === 0) {
    showToast('Nessuna fattura PDF da confermare.');
    return;
  }
  const results = files.map(r => ({
    ...r,
    source_origin: 'downloads_folder',
    items: (r.items || []).map(it => ({
      ...it,
      selected_valuation_key: it.valuation_key || '',
      apply: Boolean(it.matched && it.valuation_key)
    }))
  }));
  state.invoicePdfDraft = { mode: 'pdf', source_origin: 'downloads_folder', results };
  renderInvoicePdfModal();
}

async function ignorePendingDownloads(filesOrKeys = null) {
  const list = filesOrKeys || state.pendingDownloadInvoices;
  if (!list || list.length === 0) return;
  const keysToMark = list.map(item => ({
    file_key: item.download_file_key || item.file_key || item.file_name,
    file_name: item.file_name,
    invoice_number: item.invoice_number,
    status: 'ignored'
  }));

  try {
    const res = await apiFetch('/api/invoices/mark-downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: keysToMark })
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      keysToMark.forEach(k => state.autoPromptedDownloadKeys.add(k.file_key));
      state.pendingDownloadInvoices = state.pendingDownloadInvoices.filter(
        p => !keysToMark.some(k => k.file_key === p.download_file_key)
      );
      renderMagDownloadsBanner();
      closeInvoicePdfModal();
      showToast('File ignorato/i da Download per le notifiche future.');
    }
  } catch (err) {
    showToast(`Errore: ${err.message}`);
  }
}

function initMagazzinoDragAndDrop() {
  const dropZone = document.getElementById('magDropZone');
  const viewMag = document.getElementById('viewMagazzino');
  if (!dropZone || !viewMag) return;

  const isPdfTransfer = (e) => {
    if (!e.dataTransfer || !e.dataTransfer.types) return false;
    return Array.from(e.dataTransfer.types).includes('Files');
  };

  ['dragenter', 'dragover'].forEach(evtName => {
    dropZone.addEventListener(evtName, (e) => {
      if (!isPdfTransfer(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('drag-over');
    });
    viewMag.addEventListener(evtName, (e) => {
      if (!isPdfTransfer(e)) return;
      e.preventDefault();
      e.stopPropagation();
      viewMag.classList.add('mag-view-drag-over');
    });
  });

  ['dragleave', 'dragend'].forEach(evtName => {
    dropZone.addEventListener(evtName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('drag-over');
    });
    viewMag.addEventListener(evtName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      viewMag.classList.remove('mag-view-drag-over');
    });
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-over');
    viewMag.classList.remove('mag-view-drag-over');
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      handleMagPdfUpload(files);
    }
  });

  viewMag.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-over');
    viewMag.classList.remove('mag-view-drag-over');
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      handleMagPdfUpload(files);
    }
  });
}

function openManualValuationModal(item) {
  const existing = state.warehouseValuations?.[item.valuation_key] || null;
  state.invoicePdfDraft = {
    mode: 'manual',
    item,
    existing,
    form: {
      unit_price_list: item.unit_price_list ?? '',
      discount_pct: item.discount_pct ?? '',
      unit_price: item.unit_price ?? '',
      total_price: item.total_price ?? '',
      invoice_number: item.invoice_number || '',
      invoice_date: item.invoice_date || ''
    }
  };
  renderInvoicePdfModal();
}

function renderInvoicePdfModal() {
  const draft = state.invoicePdfDraft;
  const overlay = document.getElementById('invoicePdfModalOverlay');
  const titleEl = document.getElementById('invoicePdfModalTitle');
  const subEl = document.getElementById('invoicePdfModalSub');
  const bodyEl = document.getElementById('invoicePdfModalBody');
  const removeBtn = document.getElementById('invoicePdfRemoveBtn');
  const ignoreDlBtn = document.getElementById('invoicePdfIgnoreDownloadBtn');
  const confirmBtn = document.getElementById('invoicePdfConfirmBtn');
  if (!draft || !overlay || !bodyEl) return;

  if (draft.mode === 'manual') {
    const it = draft.item;
    const f = draft.form;
    if (titleEl) titleEl.textContent = '✏️ Valorizzazione Manuale Articolo in Magazzino';
    if (subEl) {
      subEl.textContent = `${it.quote_code} · ${it.client_name} · EM ${it.em_number || '—'} · ${it.description}`;
    }
    if (removeBtn) removeBtn.classList.toggle('hidden', !draft.existing);
    if (ignoreDlBtn) ignoreDlBtn.classList.add('hidden');
    if (confirmBtn) confirmBtn.textContent = '💾 Salva Prezzo Articolo';

    bodyEl.innerHTML = `<div class="invoice-file-block">
      <div class="invoice-file-head">
        <div>
          <strong>${escapeHtml(it.description)}</strong>
          <div class="sub-meta">Fornitore: ${escapeHtml(it.supplier)} · Q.tà in magazzino: <strong>${it.qty !== null ? formatQty(it.qty) : '—'} ${escapeHtml(it.uom || '')}</strong></div>
        </div>
      </div>
      <div class="invoice-grid-fields">
        <div class="invoice-field">
          <label for="manualUnitListInp">Prezzo Listino (€)</label>
          <input type="number" step="0.0001" min="0" id="manualUnitListInp" value="${escapeHtml(f.unit_price_list)}" placeholder="es. 138.00" />
        </div>
        <div class="invoice-field">
          <label for="manualDiscountInp">Sconto (%)</label>
          <input type="number" step="0.01" min="0" max="100" id="manualDiscountInp" value="${escapeHtml(f.discount_pct)}" placeholder="es. 68" />
        </div>
        <div class="invoice-field">
          <label for="manualUnitNetInp">Prezzo Unit. Netto (€)</label>
          <input type="number" step="0.0001" min="0" id="manualUnitNetInp" value="${escapeHtml(f.unit_price)}" placeholder="es. 44.16" />
        </div>
        <div class="invoice-field">
          <label for="manualTotalInp">Valore Totale Netto (€)</label>
          <input type="number" step="0.01" min="0" id="manualTotalInp" value="${escapeHtml(f.total_price)}" placeholder="es. 2368.30" />
        </div>
        <div class="invoice-field">
          <label for="manualInvNumInp">N. Fattura Fornitore</label>
          <input type="text" id="manualInvNumInp" value="${escapeHtml(f.invoice_number)}" placeholder="es. 260005873 / 2026" />
        </div>
        <div class="invoice-field">
          <label for="manualInvDateInp">Data Fattura</label>
          <input type="date" id="manualInvDateInp" value="${escapeHtml(f.invoice_date)}" />
        </div>
      </div>
    </div>`;

    const qty = Number(it.qty) || 0;
    const listInp = document.getElementById('manualUnitListInp');
    const discInp = document.getElementById('manualDiscountInp');
    const netInp = document.getElementById('manualUnitNetInp');
    const totInp = document.getElementById('manualTotalInp');

    const recalcFromList = () => {
      const lp = parseFloat(listInp.value);
      const sc = parseFloat(discInp.value);
      if (Number.isFinite(lp) && lp >= 0) {
        const net = Number.isFinite(sc) ? lp * (1 - sc / 100) : lp;
        const rNet = Math.round(net * 10000) / 10000;
        netInp.value = String(rNet);
        if (qty > 0) totInp.value = String(Math.round(rNet * qty * 100) / 100);
      }
    };
    listInp?.addEventListener('input', recalcFromList);
    discInp?.addEventListener('input', recalcFromList);
    netInp?.addEventListener('input', () => {
      const net = parseFloat(netInp.value);
      if (Number.isFinite(net) && net >= 0 && qty > 0) {
        totInp.value = String(Math.round(net * qty * 100) / 100);
      }
    });
    totInp?.addEventListener('input', () => {
      const tot = parseFloat(totInp.value);
      if (Number.isFinite(tot) && tot >= 0 && qty > 0) {
        netInp.value = String(Math.round((tot / qty) * 10000) / 10000);
      }
    });

    overlay.classList.remove('hidden');
    setTimeout(() => netInp?.focus(), 30);
    return;
  }

  // Modalità PDF multi-riga
  if (titleEl) {
    titleEl.textContent = draft.source_origin === 'downloads_folder'
      ? '📥 Fatture Rilevate in Download — Conferma Prezzi'
      : '📄 Valorizzazione Materiali da Fattura Fornitore PDF';
  }
  if (subEl) {
    subEl.textContent = 'Controlla gli abbinamenti automatici trovati nei PDF (commessa, EM, OF, quantità) e salva i prezzi.';
  }
  if (removeBtn) removeBtn.classList.add('hidden');
  if (ignoreDlBtn) ignoreDlBtn.classList.toggle('hidden', draft.source_origin !== 'downloads_folder');
  if (confirmBtn) confirmBtn.textContent = '💾 Applica e Salva Valorizzazioni';

  const results = draft.results || [];
  bodyEl.innerHTML = results
    .map((fileRes, fIdx) => {
      const whOptions = fileRes.available_warehouse_items || [];
      const originBadge = fileRes.source_origin === 'downloads_folder'
        ? `<span class="invoice-source-badge">📥 Dalla cartella Download</span>`
        : `<span class="invoice-source-badge">📄 File caricato / trascinato</span>`;

      const headerHtml = `<div class="invoice-file-head">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>📄 ${escapeHtml(fileRes.file_name || 'Fattura PDF')}</strong>
            ${originBadge}
          </div>
          <div class="sub-meta">
            Fornitore: <strong>${escapeHtml(fileRes.supplier_name || 'Non rilevato')}</strong>
            ${fileRes.invoice_number ? ` · Fatt. <strong>${escapeHtml(fileRes.invoice_number)}</strong>` : ''}
            ${fileRes.invoice_date ? ` del <strong>${formatDateIt(fileRes.invoice_date)}</strong>` : ''}
          </div>
        </div>
        <span class="badge badge-info">${(fileRes.items || []).length} righe estratte</span>
      </div>`;

      if (!fileRes.items || fileRes.items.length === 0) {
        return `<div class="invoice-file-block">${headerHtml}<div class="sub-meta">Nessuna riga articolo con quantità/importo riconosciuta in questo PDF. Puoi valorizzare gli articoli manualmente cliccando "✏️ Valorizza" sulla tabella.</div></div>`;
      }

      const itemsHtml = fileRes.items
        .map((it, iIdx) => {
          const matchedCls = it.selected_valuation_key ? 'invoice-match-ok' : 'invoice-match-miss';
          const matchedTxt = it.selected_valuation_key
            ? `✓ Abbinato (${it.confidence || 100}%: ${(it.match_reasons || []).join(', ') || 'Manuale'})`
            : '⚠ Nessun abbinamento automatico — seleziona l’articolo';

          const selectOpts = [
            `<option value="">— Non collegare / Salta riga —</option>`,
            ...whOptions.map(w => {
              const sel = w.valuation_key === it.selected_valuation_key ? 'selected' : '';
              const label = `${w.quote_code} · ${w.client_name} · EM ${w.em_number || '—'} · ${w.description} (${w.qty !== null ? formatQty(w.qty) : '—'} ${w.uom || ''})`;
              return `<option value="${escapeHtml(w.valuation_key)}" ${sel}>${escapeHtml(label)}</option>`;
            })
          ].join('');

          return `<div class="invoice-item-card" data-f-idx="${fIdx}" data-i-idx="${iIdx}">
            <div class="invoice-item-top">
              <div>
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
                  <input type="checkbox" class="inv-apply-cb" ${it.apply ? 'checked' : ''} />
                  <strong>${escapeHtml(it.description || 'Articolo')}</strong>
                </label>
                <div class="sub-meta">
                  Q.tà PDF: <strong>${it.qty !== null ? formatQty(it.qty) : '—'} ${escapeHtml(it.uom || '')}</strong>
                  ${it.ddt_ref ? ` · Rif. DDT: <strong>${escapeHtml(it.ddt_ref)}</strong>` : ''}
                  ${it.of_ref ? ` · Rif. OF: <strong>${escapeHtml(it.of_ref)}</strong>` : ''}
                  ${it.raw_commessa_lines?.length ? ` · Rif.: <strong>${escapeHtml(it.raw_commessa_lines.join(' '))}</strong>` : ''}
                </div>
              </div>
              <span class="invoice-match-pill ${matchedCls}">${escapeHtml(matchedTxt)}</span>
            </div>
            <div class="invoice-field">
              <label>Articolo in Giacenza Magazzino collegato</label>
              <select class="inv-wh-select">${selectOpts}</select>
            </div>
            <div class="invoice-grid-fields">
              <div class="invoice-field">
                <label>Listino (€)</label>
                <input type="number" step="0.0001" min="0" class="inv-list-inp" value="${it.unit_price_list ?? ''}" />
              </div>
              <div class="invoice-field">
                <label>Sconto (%)</label>
                <input type="number" step="0.01" min="0" max="100" class="inv-disc-inp" value="${it.discount_pct ?? ''}" />
              </div>
              <div class="invoice-field">
                <label>Prezzo Unit. Netto (€)</label>
                <input type="number" step="0.0001" min="0" class="inv-net-inp" value="${it.unit_price ?? ''}" />
              </div>
              <div class="invoice-field">
                <label>Importo Totale Netto (€)</label>
                <input type="number" step="0.01" min="0" class="inv-tot-inp" value="${it.total_price ?? ''}" />
              </div>
            </div>
          </div>`;
        })
        .join('');

      return `<div class="invoice-file-block">${headerHtml}${itemsHtml}</div>`;
    })
    .join('');

  bodyEl.querySelectorAll('.invoice-item-card').forEach(card => {
    const fIdx = Number(card.dataset.fIdx);
    const iIdx = Number(card.dataset.iIdx);
    const rowDraft = draft.results[fIdx].items[iIdx];
    const applyCb = card.querySelector('.inv-apply-cb');
    const whSel = card.querySelector('.inv-wh-select');
    const netInp = card.querySelector('.inv-net-inp');
    const totInp = card.querySelector('.inv-tot-inp');
    const listInp = card.querySelector('.inv-list-inp');
    const discInp = card.querySelector('.inv-disc-inp');

    whSel?.addEventListener('change', () => {
      rowDraft.selected_valuation_key = whSel.value;
      rowDraft.apply = Boolean(whSel.value);
      if (applyCb) applyCb.checked = rowDraft.apply;
    });
    applyCb?.addEventListener('change', () => {
      rowDraft.apply = applyCb.checked;
    });
    listInp?.addEventListener('input', () => {
      rowDraft.unit_price_list = listInp.value === '' ? null : parseFloat(listInp.value);
    });
    discInp?.addEventListener('input', () => {
      rowDraft.discount_pct = discInp.value === '' ? null : parseFloat(discInp.value);
    });
    netInp?.addEventListener('input', () => {
      rowDraft.unit_price = netInp.value === '' ? null : parseFloat(netInp.value);
    });
    totInp?.addEventListener('input', () => {
      rowDraft.total_price = totInp.value === '' ? null : parseFloat(totInp.value);
    });
  });

  overlay.classList.remove('hidden');
}

async function persistWarehouseValuationsPayload(payload) {
  if (state.dataMode === 'genesy_live') {
    const res = await apiFetch('/api/warehouse/save-valuations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    state.warehouseValuations = data.warehouseValuations || state.warehouseValuations;
  } else {
    if (payload.deleteKey) {
      delete state.warehouseValuations[payload.deleteKey];
    } else if (Array.isArray(payload.valuations)) {
      for (const v of payload.valuations) {
        if (v?.valuation_key) state.warehouseValuations[v.valuation_key] = v;
      }
    }
    saveDemoState();
  }
}

async function saveInvoiceValuations() {
  const draft = state.invoicePdfDraft;
  if (!draft) return;

  try {
    const valuations = [];
    const processedDownloadKeys = [];

    if (draft.mode === 'manual') {
      const it = draft.item;
      const netVal = parseFloat(document.getElementById('manualUnitNetInp')?.value);
      const totVal = parseFloat(document.getElementById('manualTotalInp')?.value);
      const listVal = parseFloat(document.getElementById('manualUnitListInp')?.value);
      const discVal = parseFloat(document.getElementById('manualDiscountInp')?.value);
      const invNum = String(document.getElementById('manualInvNumInp')?.value || '').trim();
      const invDate = String(document.getElementById('manualInvDateInp')?.value || '').trim();

      if (!Number.isFinite(totVal) && !Number.isFinite(netVal)) {
        showToast('Inserisci almeno il prezzo unitario netto o il valore totale (€).');
        return;
      }
      const qty = Number(it.qty) || 0;
      const finalNet = Number.isFinite(netVal) ? netVal : qty > 0 && Number.isFinite(totVal) ? totVal / qty : null;
      const finalTot = Number.isFinite(totVal) ? totVal : qty > 0 && Number.isFinite(netVal) ? netVal * qty : netVal;

      valuations.push({
        valuation_key: it.valuation_key,
        commessa_id: it.commessa_id,
        quote_code: it.quote_code,
        em_doc_id: it.em_doc_id,
        em_number: it.em_number,
        description: it.description,
        qty: it.qty,
        uom: it.uom,
        unit_price: finalNet,
        unit_price_list: Number.isFinite(listVal) ? listVal : null,
        discount_pct: Number.isFinite(discVal) ? discVal : null,
        total_price: finalTot,
        invoice_number: invNum,
        invoice_date: invDate,
        supplier_name: it.supplier,
        source: 'manual'
      });
    } else {
      for (const fileRes of draft.results || []) {
        if (fileRes.download_file_key) {
          processedDownloadKeys.push({
            file_key: fileRes.download_file_key,
            file_name: fileRes.file_name,
            invoice_number: fileRes.invoice_number
          });
        }
        const whByKey = new Map((fileRes.available_warehouse_items || []).map(w => [w.valuation_key, w]));
        for (const row of fileRes.items || []) {
          if (!row.apply || !row.selected_valuation_key) continue;
          const wh = whByKey.get(row.selected_valuation_key);
          const qty = wh?.qty ?? row.qty ?? 0;
          const unitPrice = Number.isFinite(Number(row.unit_price)) ? Number(row.unit_price) : null;
          const totalPrice = Number.isFinite(Number(row.total_price))
            ? Number(row.total_price)
            : unitPrice !== null && qty > 0
              ? Math.round(unitPrice * qty * 100) / 100
              : null;
          valuations.push({
            valuation_key: row.selected_valuation_key,
            commessa_id: wh?.commessa_id || '',
            quote_code: wh?.quote_code || '',
            em_doc_id: wh?.em_doc_id || '',
            em_number: wh?.em_number || '',
            description: wh?.description || row.description || '',
            qty: qty || null,
            uom: wh?.uom || row.uom || '',
            unit_price: unitPrice,
            unit_price_list: Number.isFinite(Number(row.unit_price_list)) ? Number(row.unit_price_list) : null,
            discount_pct: Number.isFinite(Number(row.discount_pct)) ? Number(row.discount_pct) : null,
            total_price: totalPrice,
            invoice_number: fileRes.invoice_number || '',
            invoice_date: fileRes.invoice_date || '',
            supplier_name: fileRes.supplier_name || wh?.supplier || '',
            ddt_ref: row.ddt_ref || '',
            of_ref: row.of_ref || '',
            file_name: fileRes.file_name || '',
            source: fileRes.source_origin === 'downloads_folder' ? 'pdf_download_auto' : 'pdf_invoice'
          });
        }
      }
      if (valuations.length === 0) {
        showToast('Seleziona almeno un articolo abbinato da valorizzare.');
        return;
      }
    }

    await persistWarehouseValuationsPayload({ valuations, processedDownloadKeys });
    if (processedDownloadKeys.length > 0) {
      state.pendingDownloadInvoices = state.pendingDownloadInvoices.filter(
        p => !processedDownloadKeys.some(k => k.file_key === p.download_file_key)
      );
      renderMagDownloadsBanner();
    }
    closeInvoicePdfModal();
    renderAll();
    showToast(`Valorizzazione salvata per ${valuations.length} ${valuations.length === 1 ? 'articolo' : 'articoli'}.`);
  } catch (err) {
    showToast(`Errore salvataggio valorizzazione: ${err.message}`);
  }
}

async function deleteCurrentManualValuation() {
  const draft = state.invoicePdfDraft;
  if (!draft || draft.mode !== 'manual' || !draft.item?.valuation_key) return;
  try {
    await persistWarehouseValuationsPayload({ deleteKey: draft.item.valuation_key });
    closeInvoicePdfModal();
    renderAll();
    showToast('Valorizzazione rimossa.');
  } catch (err) {
    showToast(`Errore rimozione valorizzazione: ${err.message}`);
  }
}

// ============================================================================
// VALORIZZAZIONE AUTOMATICA MAGAZZINO DA FATTURE D'ACQUISTO GIOBBY
// ============================================================================

function closeAutoValueGiobbyModal() {
  state.autoValueGiobbyDraft = null;
  document.getElementById('autoValueGiobbyModalOverlay')?.classList.add('hidden');
}

async function handleAutoValueGiobbyClick() {
  const btn = document.getElementById('magAutoValueGiobbyBtn');
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Scansione Giobby...';
  }
  showToast('Scansione fatture di acquisto Giobby in corso...');

  try {
    const res = await apiFetch('/api/warehouse/auto-value-from-giobby', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxInvoices: 1000 })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const matches = Array.isArray(data.matches) ? data.matches : [];
    if (matches.length === 0) {
      showToast('Nessuna nuova corrispondenza trovata tra le fatture di acquisto Giobby e gli articoli in giacenza.');
      return;
    }

    // Pre-seleziona tutte le corrispondenze con confidence_score >= 70 (Alta o Media solida)
    const selectedKeys = new Set(matches.filter(m => m.confidence_score >= 70).map(m => m.valuation_key));

    state.autoValueGiobbyDraft = {
      matches,
      selectedKeys,
      totalWhArticles: data.totalWhArticles,
      unvaluedCount: data.unvaluedCount,
      invoicesEvaluated: data.invoicesEvaluated
    };

    renderAutoValueGiobbyModal();
    document.getElementById('autoValueGiobbyModalOverlay')?.classList.remove('hidden');
  } catch (err) {
    showToast(`Errore scansione Giobby: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function renderAutoValueGiobbyModal() {
  const draft = state.autoValueGiobbyDraft;
  const bodyEl = document.getElementById('autoValueGiobbyModalBody');
  if (!draft || !bodyEl) return;

  const matches = draft.matches || [];
  const selectedKeys = draft.selectedKeys || new Set();

  let selectedTotalEuro = 0;
  let selectedCount = 0;
  let highConfCount = 0;

  for (const m of matches) {
    if (m.confidence_score >= 80) highConfCount++;
    if (selectedKeys.has(m.valuation_key)) {
      selectedCount++;
      if (m.total_price) selectedTotalEuro += m.total_price;
    }
  }

  const summaryHtml = `
    <div class="auto-value-summary-banner">
      <div class="auto-value-summary-kpis">
        <div class="auto-value-kpi-item">
          <span class="kpi-label">Corrispondenze Rilevate</span>
          <span class="kpi-val">${matches.length} articoli</span>
        </div>
        <div class="auto-value-kpi-item">
          <span class="kpi-label">Alta Affidabilità (🟢)</span>
          <span class="kpi-val">${highConfCount}</span>
        </div>
        <div class="auto-value-kpi-item">
          <span class="kpi-label">Articoli Selezionati</span>
          <span class="kpi-val" id="autoValSelectedCount">${selectedCount} di ${matches.length}</span>
        </div>
        <div class="auto-value-kpi-item">
          <span class="kpi-label">Valore Netto Selezionato</span>
          <span class="kpi-val" id="autoValSelectedTotal">€ ${selectedTotalEuro.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
        </div>
      </div>
      <div style="font-size:11px;color:#15803d;max-width:320px;text-align:right;">
        Algoritmo multi-segnale: abbina fornitore, cliente, quantità decimale esatta e parole chiave descrizione.
      </div>
    </div>
  `;

  const rowsHtml = matches.map((m, idx) => {
    const isSelected = selectedKeys.has(m.valuation_key);
    const confClass = m.confidence_score >= 80 ? 'conf-badge-alta' : 'conf-badge-media';
    const reasonsHtml = (m.reasons || []).map(r => `<span class="signal-tag">${escapeHtml(r)}</span>`).join(' ');

    const listDiscStr = m.unit_price_list && m.discount_pct
      ? `<div style="font-size:10.5px;color:#64748b;">Listino: € ${m.unit_price_list.toFixed(2)} (-${m.discount_pct.toFixed(1)}%)</div>`
      : '';

    return `
      <tr class="${isSelected ? 'selected' : ''}" data-val-key="${escapeHtml(m.valuation_key)}">
        <td style="text-align:center;">
          <input type="checkbox" class="auto-val-cb" data-idx="${idx}" ${isSelected ? 'checked' : ''} />
        </td>
        <td>
          <strong>${escapeHtml(m.quote_code || '—')}</strong><br/>
          <span style="font-size:11px;color:#475569;">${escapeHtml(m.client_name || '—')}</span>
        </td>
        <td>
          <div style="font-weight:600;">${escapeHtml(m.wh_description || '—')}</div>
          <div style="font-size:11px;color:#64748b;">
            Q.tà: <strong>${m.wh_qty ?? '—'} ${escapeHtml(m.wh_uom || '')}</strong>
            ${m.wh_em_number ? ` · EM ${escapeHtml(m.wh_em_number)}` : ''}
            ${m.wh_em_date ? ` (${formatDateIt(m.wh_em_date)})` : ''}
          </div>
        </td>
        <td>
          <div><strong>FTA N. ${escapeHtml(m.invoice_number || '—')}</strong>${m.invoice_date ? ` del ${formatDateIt(m.invoice_date)}` : ''}</div>
          <div style="font-size:11px;color:#475569;">${escapeHtml(m.supplier_name || '—')}</div>
          ${m.invoice_ref ? `<div style="font-size:10.5px;color:#64748b;">Rif: ${escapeHtml(m.invoice_ref)}</div>` : ''}
        </td>
        <td style="text-align:right;">
          <strong style="color:#0f172a;font-size:13px;">€ ${(m.unit_price || 0).toFixed(2)}</strong>
          <span style="font-size:10.5px;color:#64748b;"> / ${escapeHtml(m.wh_uom || 'U.M.')}</span>
          ${listDiscStr}
        </td>
        <td style="text-align:right;">
          <strong style="color:#166534;font-size:13px;">€ ${(m.total_price || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
        </td>
        <td>
          <span class="${confClass}">${escapeHtml(m.confidence_badge || '🟢 Alta')} (${m.confidence_score}%)</span>
          <div class="signal-reasons-list" style="margin-top:4px;">${reasonsHtml}</div>
        </td>
      </tr>
    `;
  }).join('');

  const tableHtml = `
    <div class="auto-val-table-wrapper">
      <table class="auto-val-table">
        <thead>
          <tr>
            <th style="width:36px;text-align:center;">
              <input type="checkbox" id="autoValMasterCb" ${selectedCount === matches.length ? 'checked' : ''} title="Seleziona/Deseleziona tutti" />
            </th>
            <th style="width:140px;">Commessa & Cliente</th>
            <th>Articolo Magazzino</th>
            <th style="width:200px;">Fattura Giobby</th>
            <th style="width:110px;text-align:right;">Prezzo Netto</th>
            <th style="width:110px;text-align:right;">Valore Netto</th>
            <th style="width:210px;">Affidabilità & Segnali</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  `;

  bodyEl.innerHTML = summaryHtml + tableHtml;

  // Event handlers per selezione / deselezione singola e master
  const masterCb = bodyEl.querySelector('#autoValMasterCb');
  masterCb?.addEventListener('change', () => {
    if (masterCb.checked) {
      for (const m of matches) draft.selectedKeys.add(m.valuation_key);
    } else {
      draft.selectedKeys.clear();
    }
    renderAutoValueGiobbyModal();
  });

  bodyEl.querySelectorAll('.auto-val-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const idx = Number(cb.dataset.idx);
      const m = matches[idx];
      if (!m) return;
      if (cb.checked) {
        draft.selectedKeys.add(m.valuation_key);
      } else {
        draft.selectedKeys.delete(m.valuation_key);
      }
      renderAutoValueGiobbyModal();
    });
  });
}

async function confirmAutoValueGiobby() {
  const draft = state.autoValueGiobbyDraft;
  if (!draft || !Array.isArray(draft.matches)) return;

  const selectedMatches = draft.matches.filter(m => draft.selectedKeys.has(m.valuation_key));
  if (selectedMatches.length === 0) {
    showToast('Seleziona almeno un articolo abbinato da valorizzare.');
    return;
  }

  const confirmBtn = document.getElementById('autoValueGiobbyConfirmBtn');
  const origText = confirmBtn ? confirmBtn.textContent : '';
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = '⏳ Salvataggio...';
  }

  try {
    const res = await apiFetch('/api/warehouse/auto-value-from-giobby', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apply: true,
        valuations: selectedMatches
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    state.warehouseValuations = data.warehouseValuations || state.warehouseValuations;
    closeAutoValueGiobbyModal();

    renderAll();

    const totFormatted = (data.totalAppliedEuro || 0).toLocaleString('it-IT', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
    showToast(`✅ Applicate con successo ${data.appliedCount} valorizzazioni da Giobby per € ${totFormatted}!`);
  } catch (err) {
    showToast(`Errore applicazione valorizzazioni: ${err.message}`);
  } finally {
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = origText;
    }
  }
}

// ---------------- Associazioni da verificare ----------------
function renderAssocQueue() {
  const q = (state.searchQuery || '').trim().toLowerCase();
  let queue = getVisibleCommesse().filter(c => c.operational_status === 'to_verify' && !isCommessaInHistory(c));
  if (q) {
    queue = queue.filter(c => matchesCommessaSearch(c, q));
  }
  const listEl = document.getElementById('assocQueueList');
  if (queue.length === 0) {
    listEl.innerHTML = `<div class="empty-state">${q ? `Nessuna commessa in coda corrispondente alla ricerca "${escapeHtml(state.searchQuery)}".` : 'Nessuna commessa in coda.'}</div>`;
    document.getElementById('assocWorkspace').classList.add('hidden');
    return;
  }
  if (!state.selectedQueueId || !queue.some(c => c.id === state.selectedQueueId)) {
    state.selectedQueueId = queue[0].id;
    state.selectedDocIdsToLink.clear();
  }
  listEl.innerHTML = queue
    .map(
      c => {
        const dismissedSet = new Set([...(c.dismissed_suggested_doc_ids || []), ...(c.rejected_doc_ids || [])]);
        const activeSuggCount = (c.suggested_docs || []).filter(s => !(c.docs || []).some(l => l.doc_id === s.doc_id) && !dismissedSet.has(s.doc_id) && !isDocCommessaDifferent(c, s)).length;
        const suggBadge = activeSuggCount > 0
          ? `<span class="badge badge-suggested" style="margin-left:4px;" title="Trovate proposte per Nome/Cognome">💡 ${activeSuggCount} proposti</span>`
          : '';
        return `<div class="queue-item ${c.id === state.selectedQueueId ? 'selected' : ''}" data-q-id="${c.id}">
          <div class="queue-item-top">
            <span>${c.quote_code} · ${c.client_name}</span>
            <span style="display:inline-flex;align-items:center;gap:4px;">
              <span class="badge badge-verify">${c.association_status}</span>${suggBadge}
              <button type="button" class="row-action-btn action-history" data-queue-move-history="${c.id}" title="Sposta direttamente in Storico">📁</button>
            </span>
          </div>
          <div class="sub-meta">Agente: ${c.agent_name} · Sede: ${c.sede_code.toUpperCase()}</div>
          <div class="queue-reason">${c.queue_reason || ''}</div>
        </div>`;
      }
    )
    .join('');

  listEl.querySelectorAll('[data-queue-move-history]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = e.currentTarget.dataset.queueMoveHistory;
      await updateCommesseOperationalStatus([id], 'history');
    });
  });

  listEl.querySelectorAll('[data-q-id]').forEach(el => {
    el.addEventListener('click', () => {
      state.selectedQueueId = el.dataset.qId;
      state.selectedDocIdsToLink.clear();
      renderAssocQueue();
    });
  });
  renderAssocWorkspace();
}

function renderAssocWorkspace() {
  const c = state.commesse.find(x => x.id === state.selectedQueueId);
  if (!c) return;
  document.getElementById('assocWorkspace').classList.remove('hidden');
  document.getElementById('selectedQueueTitle').textContent = `Commessa: ${c.quote_code} (${c.client_name})`;
  const selBox = document.getElementById('selectedQueueBox');
  selBox.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
    <div><strong>${c.quote_code}</strong> — ${c.client_name}<div class="sub-meta">${c.queue_reason || ''}</div></div>
    <button type="button" id="queueMoveHistoryBtn" class="btn btn-secondary btn-xs" title="Sposta direttamente questa commessa in Storico">📁 Sposta in Storico</button>
  </div>`;
  document.getElementById('queueMoveHistoryBtn')?.addEventListener('click', async () => {
    await updateCommesseOperationalStatus([c.id], 'history');
  });

  // Proposte automatiche per nome / cognome
  const queueSuggBox = document.getElementById('queueSuggestedDocsBox');
  const queueSuggList = document.getElementById('queueSuggestedDocsList');
  const queueSuggCount = document.getElementById('queueSuggestedCount');
  const queueAcceptAllBtn = document.getElementById('queueAcceptAllSuggestedBtn');
  const queueDismissAllBtn = document.getElementById('queueDismissAllSuggestedBtn');
  const queueDismissedFooter = document.getElementById('queueDismissedSummary');

  const dismissedSet = new Set([...(c.dismissed_suggested_doc_ids || []), ...(c.rejected_doc_ids || [])]);
  const linkedHere = new Set((c.docs || []).map(l => l.doc_id));
  const suggestedDocs = (c.suggested_docs || []).filter(s => !linkedHere.has(s.doc_id) && !dismissedSet.has(s.doc_id) && !isDocActivelyLinkedElsewhere(s.doc_id, c.id) && !isDocCommessaDifferent(c, s));
  const dismissedCount = (c.dismissed_suggested_doc_ids || []).length;

  if (queueSuggBox) {
    if (suggestedDocs.length > 0 || dismissedCount > 0) {
      queueSuggBox.classList.remove('hidden');
      if (queueSuggCount) queueSuggCount.textContent = `${suggestedDocs.length} proposti`;

      if (queueSuggList) {
        if (suggestedDocs.length > 0) {
          queueSuggList.innerHTML = suggestedDocs
            .map(s => {
              const badgeCls = getMatchBadgeClass(s.match_type);
              const isIntsal = s.doc_type === 'FTV' && (s.has_intsal || Boolean(getDoc(s.doc_id)?.has_intsal));
              const intsalBadge = isIntsal
                ? `<span class="badge-ftv" title="${escapeHtml(s.intsal_desc || 'Fattura di vendita con saldo finale INTSAL')}">📄 Fattura Saldo</span>`
                : '';
              const btnLabel = isIntsal ? '+ Collega Saldo (Archivia)' : '+ Associa';
              const btnStyle = isIntsal ? 'style="background:#059669;border-color:#047857;"' : '';
              return `<div class="suggested-doc-card ${isIntsal ? 'suggested-doc-intsal' : ''}">
                <div class="suggested-doc-info">
                  <div class="suggested-doc-top">
                    <span class="badge-pct ${getPctBadgeClass(s.match_confidence)}">${s.match_confidence || 60}%</span>
                    <span class="badge badge-history">${s.doc_type}</span>
                    <strong><a class="code-link" data-doc-id="${s.doc_id}">${s.doc_type} ${s.doc_number} ↗</a></strong>
                    ${intsalBadge}
                    <span class="${badgeCls}">${s.match_label}</span>
                    <span class="muted-text" style="font-size:10px;">"${s.matched_word}"</span>
                    ${s.doc_date ? `<span class="date-chip date-neutral">${formatDateIt(s.doc_date)}</span>` : ''}
                  </div>
                  <div class="suggested-doc-meta" title="${s.contact_name} · Rif: ${s.reference || '—'}">${s.contact_name} · Rif: ${s.reference || '—'}</div>
                </div>
                <div class="suggested-doc-actions">
                  <button type="button" class="btn btn-ghost btn-xs text-danger" data-q-suggest-discard="${s.doc_id}" title="Scarta proposta e non riproporla più per questa commessa">✕ Scarta</button>
                  <button type="button" class="btn btn-primary btn-xs" ${btnStyle} data-q-suggest-link="${s.doc_id}" title="${isIntsal ? 'Associa Fattura di Saldo e archivia commessa in Storico' : 'Associa alla commessa'}">${btnLabel}</button>
                </div>
              </div>`;
            })
            .join('');

          queueSuggList.querySelectorAll('[data-q-suggest-link]').forEach(btn => {
            btn.addEventListener('click', e => {
              const docId = e.currentTarget.dataset.qSuggestLink;
              if (!Array.isArray(c.docs)) c.docs = [];
              c.docs.push({ doc_id: docId, link_source: 'manual', link_status: 'active' });
              const docObj = getDoc(docId);
              if (docObj && docObj.doc_type === 'FTV' && docObj.has_intsal) {
                c.operational_status = 'history';
                c.manual_operational_status = 'history';
                c.association_status = 'manual_ok';
                c.queue_reason = null;
                showToast(`Fattura di Saldo ${docObj.doc_number} associata: commessa archiviata in Storico.`);
              } else if (docObj && docObj.doc_type === 'OC') {
                c.operational_status = 'active';
                c.manual_operational_status = 'active';
                c.association_status = 'manual_ok';
                c.queue_reason = null;
                showToast(`OC ${docObj.doc_number} associato: commessa passata in Attive.`);
              } else {
                showToast(`Documento ${docObj ? docObj.doc_number : docId} associato a ${c.quote_code}.`);
              }
              if (docObj && docObj.doc_type === 'EM') {
                syncCommessaMaterialsWithEm(c);
              }
              if (state.dataMode === 'genesy_live') {
                apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) }).catch(console.error);
              } else {
                saveDemoState();
              }
              showToast(`Documento ${docObj ? docObj.doc_number : docId} associato a ${c.quote_code}.`);
              renderAll();
            });
          });

          queueSuggList.querySelectorAll('[data-q-suggest-discard]').forEach(btn => {
            btn.addEventListener('click', e => {
              e.stopPropagation();
              const docId = e.currentTarget.dataset.qSuggestDiscard;
              if (!Array.isArray(c.dismissed_suggested_doc_ids)) c.dismissed_suggested_doc_ids = [];
              if (!c.dismissed_suggested_doc_ids.includes(docId)) c.dismissed_suggested_doc_ids.push(docId);
              if (!Array.isArray(c.rejected_doc_ids)) c.rejected_doc_ids = [];
              if (!c.rejected_doc_ids.includes(docId)) c.rejected_doc_ids.push(docId);
              if (Array.isArray(c.suggested_docs)) c.suggested_docs = c.suggested_docs.filter(s => s.doc_id !== docId);

              if (state.dataMode === 'genesy_live') {
                apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) })
                  .then(r => r.json())
                  .then(res => { if (res?.ok && res.commessa) c.version = res.commessa.version; })
                  .catch(console.error);
              } else {
                saveDemoState();
              }
              const docObj = getDoc(docId);
              const docName = docObj ? `${docObj.doc_type} ${docObj.doc_number}` : docId;
              showToast(`Proposta ${docName} scartata per ${c.quote_code}.`);
              renderAll();
            });
          });
        } else {
          queueSuggList.innerHTML = '<div class="muted-text" style="padding:6px 2px;">Tutte le proposte sono state associate o scartate.</div>';
        }
      }

      if (queueDismissedFooter) {
        if (dismissedCount > 0) {
          queueDismissedFooter.innerHTML = `<span>🚫 ${dismissedCount} proposta/e scartata/e</span><button type="button" id="queueRestoreDismissedBtn" class="suggested-restore-link">↺ Ripristina</button>`;
          queueDismissedFooter.classList.remove('hidden');
          const restoreBtn = document.getElementById('queueRestoreDismissedBtn');
          if (restoreBtn) {
            restoreBtn.onclick = () => {
              c.dismissed_suggested_doc_ids = [];
              c.rejected_doc_ids = [];
              if (state.dataMode === 'genesy_live') {
                apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) }).catch(console.error);
              } else {
                saveDemoState();
              }
              showToast(`Proposte scartate ripristinate per ${c.quote_code}.`);
              renderAll();
            };
          }
        } else {
          queueDismissedFooter.classList.add('hidden');
        }
      }

      if (queueDismissAllBtn) {
        queueDismissAllBtn.disabled = suggestedDocs.length === 0;
        queueDismissAllBtn.onclick = () => {
          if (suggestedDocs.length === 0) return;
          if (!Array.isArray(c.dismissed_suggested_doc_ids)) c.dismissed_suggested_doc_ids = [];
          if (!Array.isArray(c.rejected_doc_ids)) c.rejected_doc_ids = [];
          const count = suggestedDocs.length;
          for (const s of suggestedDocs) {
            if (!c.dismissed_suggested_doc_ids.includes(s.doc_id)) c.dismissed_suggested_doc_ids.push(s.doc_id);
            if (!c.rejected_doc_ids.includes(s.doc_id)) c.rejected_doc_ids.push(s.doc_id);
          }
          if (state.dataMode === 'genesy_live') {
            apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) }).catch(console.error);
          } else {
            saveDemoState();
          }
          showToast(`Scartate ${count} proposte per ${c.quote_code}.`);
          renderAll();
        };
      }

      if (queueAcceptAllBtn) {
        queueAcceptAllBtn.disabled = suggestedDocs.length === 0;
        queueAcceptAllBtn.onclick = () => {
          if (!Array.isArray(c.docs)) c.docs = [];
          let ocAdded = false;
          let emAdded = false;
          let ftvIntsalAdded = false;
          for (const s of suggestedDocs) {
            if (!c.docs.some(l => l.doc_id === s.doc_id)) {
              c.docs.push({ doc_id: s.doc_id, link_source: 'manual', link_status: 'active' });
              if (s.doc_type === 'OC') ocAdded = true;
              if (s.doc_type === 'EM') emAdded = true;
              if (s.doc_type === 'FTV' && (s.has_intsal || Boolean(getDoc(s.doc_id)?.has_intsal))) ftvIntsalAdded = true;
            }
          }
          if (ftvIntsalAdded) {
            c.operational_status = 'history';
            c.manual_operational_status = 'history';
            c.association_status = 'manual_ok';
            c.queue_reason = null;
          } else if (ocAdded || (c.docs || []).some(l => l.link_status !== 'rejected')) {
            c.operational_status = 'active';
            c.manual_operational_status = 'active';
            c.association_status = 'manual_ok';
            c.queue_reason = null;
          }
          if (emAdded) {
            syncCommessaMaterialsWithEm(c);
          }
          if (state.dataMode === 'genesy_live') {
            apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) }).catch(console.error);
          } else {
            saveDemoState();
          }
          showToast(`Associate tutte le ${suggestedDocs.length} proposte a ${c.quote_code}.`);
          renderAll();
        };
      }
    } else {
      queueSuggBox.classList.add('hidden');
    }
  }

  const q = document.getElementById('giobbySearchInput').value.trim().toLowerCase();
  const tFilter = document.getElementById('giobbyTypeFilter').value;
  const results = state.giobbyDocs.filter(doc => {
    if (doc.sede_code !== c.sede_code || linkedHere.has(doc.id) || isDocActivelyLinkedElsewhere(doc.id, c.id)) return false;
    if (tFilter !== 'ALL' && doc.doc_type !== tFilter) return false;
    return docMatchesSearch(doc, q);
  });

  const resultsEl = document.getElementById('giobbySearchResults');
  resultsEl.innerHTML = results.length
    ? results
        .map(
          doc => {
            const extraAddr = [doc.dest_address, doc.dest_city].filter(Boolean).join(', ');
            return `<div class="giobby-doc-row"><label><input type="checkbox" data-pick-doc="${doc.id}" ${state.selectedDocIdsToLink.has(doc.id) ? 'checked' : ''} /><span><strong>${doc.doc_type}</strong> ${doc.doc_number} · ${doc.contact_name} <span class="muted-text">(Rif: ${doc.reference || '—'}${extraAddr ? ` · 📍 ${extraAddr}` : ''})</span></span></label></div>`;
          }
        )
        .join('')
    : '<div class="empty-state">Nessun documento Giobby disponibile.</div>';

  resultsEl.querySelectorAll('[data-pick-doc]').forEach(cb => {
    cb.addEventListener('change', e => {
      if (e.target.checked) state.selectedDocIdsToLink.add(e.target.dataset.pickDoc);
      else state.selectedDocIdsToLink.delete(e.target.dataset.pickDoc);
      document.getElementById('selectedDocsCount').textContent = `${state.selectedDocIdsToLink.size} selezionati`;
      document.getElementById('confirmManualLinkBtn').disabled = state.selectedDocIdsToLink.size === 0;
    });
  });

  const linked = getCommessaDocs(c);
  document.getElementById('queueLinkedDocsList').innerHTML = linked.length
    ? linked.map(item => `<div class="giobby-doc-row"><span><strong>${item.doc.doc_type}</strong> <a class="code-link" data-doc-id="${item.doc.id}">${item.doc.doc_number} ↗</a> ${getDocLinkBadgeHtml(item)}</span><button class="btn btn-danger-outline btn-xs" data-q-unlink="${item.doc.id}">Rimuovi</button></div>`).join('')
    : '<div class="muted-text">Nessun documento associato.</div>';

  document.querySelectorAll('[data-q-unlink]').forEach(btn => {
    btn.addEventListener('click', async e => {
      if (!confirm('Confermi la rimozione?')) return;
      c.docs = c.docs.filter(l => l.doc_id !== e.target.dataset.qUnlink);
      if (state.dataMode === 'genesy_live') {
        try {
          const res = await apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) });
          const saveRes = await res.json();
          if (saveRes.ok && saveRes.commessa) {
            Object.assign(c, saveRes.commessa);
          }
        } catch (err) {
          console.error('Errore salvataggio rimozione documento:', err);
        }
      } else {
        saveDemoState();
      }
      renderAll();
    });
  });

  document.getElementById('assocAuditList').innerHTML = state.auditLog
    .slice(0, 8)
    .map(a => `<div class="audit-row"><strong>${a.at}</strong> · ${a.user}: ${a.action}</div>`)
    .join('');
}

async function confirmManualAssociations() {
  const c = state.commesse.find(x => x.id === state.selectedQueueId);
  if (!c || state.selectedDocIdsToLink.size === 0) return;
  const nums = [];
  let emAdded = false;
  if (!Array.isArray(c.docs)) c.docs = [];
  for (const docId of state.selectedDocIdsToLink) {
    if (!c.docs.some(l => l.doc_id === docId)) {
      c.docs.push({ doc_id: docId, link_source: 'manual', link_status: 'active' });
      const doc = getDoc(docId);
      if (doc) {
        nums.push(doc.doc_number);
        if (doc.doc_type === 'EM') emAdded = true;
      }
    }
  }
  if (emAdded) {
    syncCommessaMaterialsWithEm(c);
  }
  const hasIntsalFtv = getCommessaDocs(c, 'FTV').some(it => it.doc?.has_intsal);
  if (hasIntsalFtv) {
    c.association_status = 'manual_ok';
    c.operational_status = 'history';
    c.manual_operational_status = 'history';
    c.queue_reason = null;
  } else if ((c.docs || []).some(l => l.link_status !== 'rejected')) {
    c.association_status = 'manual_ok';
    c.operational_status = 'active';
    c.manual_operational_status = 'active';
    c.queue_reason = null;
  }
  state.auditLog.unshift({ at: new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }), user: 'Operatore', action: `Associati [${nums.join(', ')}] a ${c.quote_code}` });
  state.selectedDocIdsToLink.clear();
  if (state.dataMode === 'genesy_live') {
    try {
      const res = await apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) });
      const saveRes = await res.json();
      if (saveRes.ok && saveRes.commessa) {
        Object.assign(c, saveRes.commessa);
      }
    } catch (err) {
      console.error('Errore salvataggio associazione manuale:', err);
    }
  } else {
    saveDemoState();
  }
  showToast(`Associazione confermata per ${c.quote_code}.`);
  renderAll();
}

// ---------------- Memos Drawer ----------------
function renderMemos() {
  document.getElementById('memoCountBadge').textContent = state.memos.length;
  document.getElementById('memoList').innerHTML = state.memos.length
    ? state.memos
        .map(m => `<div class="memo-item"><span>${m.text}</span><button class="btn btn-ghost btn-xs" data-del-memo="${m.id}">✕</button></div>`)
        .join('')
    : '<div class="muted-text">Nessun promemoria.</div>';

  document.querySelectorAll('[data-del-memo]').forEach(btn => {
    btn.addEventListener('click', e => {
      state.memos = state.memos.filter(m => m.id !== e.target.dataset.delMemo);
      saveDemoState();
      renderMemos();
    });
  });
}

// ---------------- Modale Creazione Ordine Fornitore Giobby (OF) ----------------
async function openCreateOfModal(commessaId) {
  const c = state.commesse.find(item => item.id === commessaId);
  if (!c) {
    showToast('Commessa non trovata.', 'error');
    return;
  }

  state.createOfCommessaId = c.id;

  const titleEl = document.getElementById('createOfModalTitle');
  const badgeEl = document.getElementById('createOfCommessaBadge');
  if (titleEl) titleEl.textContent = '⚡ Compila e Crea Ordine Fornitore su Giobby';
  if (badgeEl) badgeEl.textContent = `${c.quote_code || c.id} — ${c.client_name}`;

  const errBox = document.getElementById('createOfErrorBox');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }

  const refInp = document.getElementById('createOfReference');
  if (refInp) {
    refInp.value = `${c.client_name} - ${c.quote_code || c.id}`.trim();
  }

  const dateInp = document.getElementById('createOfExpectedDate');
  if (dateInp) {
    dateInp.value = c.deadline_date ? c.deadline_date.slice(0, 10) : '';
  }

  const odvInp = document.getElementById('createOfOdvRef');
  if (odvInp) {
    const ocLink = (c.docs || []).find(l => {
      const doc = (state.giobbyDocs || []).find(d => d.id === l.doc_id);
      return doc && doc.doc_type === 'OC';
    });
    if (ocLink) {
      const ocDoc = (state.giobbyDocs || []).find(d => d.id === ocLink.doc_id);
      if (ocDoc) {
        odvInp.value = `Riferimento a ODV N. ${ocDoc.doc_number} del ${formatDateIt(ocDoc.doc_date)}`;
      } else {
        odvInp.value = '';
      }
    } else {
      odvInp.value = '';
    }
  }

  const noteInp = document.getElementById('createOfNote');
  if (noteInp) noteInp.value = '';

  const tbody = document.getElementById('createOfRowsTbody');
  if (tbody) tbody.innerHTML = '';

  const matsToOrder = (c.materials || []).filter(m => {
    if (m.is_excluded) return false;
    if (m.source_type === 'to_order' || m.receipt_status === 'da_ordinare') return true;
    if (/battiscop|\bbatt\b/i.test(m.description || '') && !m.linked_of_id) return true;
    if (!m.is_ready && m.source_type !== 'warehouse') return true;
    return false;
  });

  if (matsToOrder.length > 0) {
    for (const m of matsToOrder) {
      addCreateOfRow({
        materialId: m.id,
        code: m.item_code || '',
        description: m.description || '',
        quantity: m.qty_oc || m.qty_of || 1,
        um: (m.uom || 'MQ').toUpperCase(),
        price: 0
      });
    }
  } else {
    addCreateOfRow();
  }

  const vendorSel = document.getElementById('createOfVendorSelect');
  const vendorFilter = document.getElementById('createOfVendorFilter');
  if (vendorFilter) vendorFilter.value = '';

  if (!state.giobbyVendors || state.giobbyVendors.length === 0) {
    if (vendorSel) {
      vendorSel.innerHTML = '<option value="">⏳ Caricamento fornitori Giobby...</option>';
      vendorSel.disabled = true;
    }
    try {
      const res = await apiFetch('/api/giobby/vendors');
      if (res.ok) {
        const data = await res.json();
        if (data.ok && Array.isArray(data.vendors)) {
          state.giobbyVendors = data.vendors;
        }
      }
    } catch (err) {
      console.warn('Errore caricamento fornitori Giobby:', err);
    }
    if (vendorSel) vendorSel.disabled = false;
  }

  const selectedMatSupplier = matsToOrder.find(m => m.supplier_name && m.supplier_name.trim())?.supplier_name?.trim() || '';
  let suggestedVendorName = selectedMatSupplier;
  if (!suggestedVendorName) {
    const allDesc = (c.materials || []).map(m => m.description || '').join(' ').toLowerCase();
    if (/battiscop|\bbatt\b/.test(allDesc)) {
      suggestedVendorName = 'SPADA';
    } else if (/parquet|miniplank|plank|rovere|tavole|prefinito/.test(allDesc)) {
      suggestedVendorName = 'ITALWOOD';
    }
  }

  renderCreateOfVendorOptions('', suggestedVendorName);

  const modalOverlay = document.getElementById('createOfModalOverlay');
  if (modalOverlay) modalOverlay.classList.remove('hidden');
}

function renderCreateOfVendorOptions(filterText = '', preferredName = '') {
  const sel = document.getElementById('createOfVendorSelect');
  if (!sel) return;

  const vendors = state.giobbyVendors || [];
  const query = String(filterText || '').trim().toLowerCase();

  const filtered = query
    ? vendors.filter(v => v.name.toLowerCase().includes(query) || (v.city && v.city.toLowerCase().includes(query)))
    : vendors;

  let html = '<option value="">-- Seleziona Fornitore Giobby (' + filtered.length + ') --</option>';
  let autoSelectedVal = '';

  for (const v of filtered) {
    const isPreferred = !autoSelectedVal && preferredName && v.name.toUpperCase().includes(preferredName.toUpperCase());
    if (isPreferred) {
      autoSelectedVal = v.idVendor;
    }
    html += `<option value="${escapeHtml(v.idVendor)}" data-contact="${escapeHtml(String(v.idContact || ''))}" data-name="${escapeHtml(v.name)}" data-addr="${escapeHtml(v.address || '')}" data-city="${escapeHtml(v.city || '')}" data-vat="${escapeHtml(v.vatCode || '')}">${escapeHtml(v.name)}${v.city ? ` (${escapeHtml(v.city)})` : ''}</option>`;
  }

  sel.innerHTML = html;
  if (autoSelectedVal) {
    sel.value = autoSelectedVal;
  }
  updateCreateOfVendorInfo();
}

function updateCreateOfVendorInfo() {
  const sel = document.getElementById('createOfVendorSelect');
  const infoEl = document.getElementById('createOfVendorInfo');
  if (!sel || !infoEl) return;
  const opt = sel.options[sel.selectedIndex];
  if (!opt || !sel.value) {
    infoEl.textContent = '';
    return;
  }
  const name = opt.dataset.name || '';
  const addr = opt.dataset.addr || '';
  const city = opt.dataset.city || '';
  const vat = opt.dataset.vat || '';
  const parts = [];
  if (addr) parts.push(addr);
  if (city) parts.push(city);
  if (vat) parts.push(`P.IVA / C.F.: ${vat}`);
  infoEl.innerHTML = `📍 <strong>${escapeHtml(name)}</strong> ${parts.length ? '— ' + escapeHtml(parts.join(' · ')) : ''}`;
}

function addCreateOfRow(data = {}) {
  const tbody = document.getElementById('createOfRowsTbody');
  if (!tbody) return;

  const tr = document.createElement('tr');
  if (data.materialId) tr.dataset.materialId = data.materialId;

  const umOptions = ['MQ', 'ML', 'PZ', 'NR', 'KG', 'PACCHI'];
  const curUm = String(data.um || 'MQ').toUpperCase();
  const umSelectHtml = `<select class="select-filter create-of-row-um" style="padding:4px 6px; font-size:12px; width:100%;">
    ${umOptions.map(u => `<option value="${u}" ${u === curUm ? 'selected' : ''}>${u}</option>`).join('')}
  </select>`;

  tr.innerHTML = `
    <td style="vertical-align:top;">
      <input type="text" class="input-search input-sm create-of-row-code" placeholder="Codice" value="${escapeHtml(data.code || '')}" style="width:100%; font-size:11.5px; padding:5px 6px;" />
    </td>
    <td style="vertical-align:top;">
      <textarea class="input-search input-sm create-of-row-desc" rows="2" placeholder="Descrizione articolo obbligatoria" style="width:100%; font-size:12px; font-weight:600; padding:5px 8px; resize:vertical; min-height:46px; line-height:1.35; font-family:inherit;" required>${escapeHtml(data.description || '')}</textarea>
    </td>
    <td style="text-align:right; vertical-align:top;">
      <input type="number" step="any" min="0.01" class="input-search input-sm create-of-row-qty" placeholder="Q.tà" value="${data.quantity !== undefined && data.quantity !== null ? data.quantity : 1}" style="width:80px; text-align:right; font-size:12px; font-weight:700; padding:5px 6px;" required />
    </td>
    <td style="vertical-align:top;">
      ${umSelectHtml}
    </td>
    <td style="text-align:right; vertical-align:top;">
      <input type="number" step="0.01" min="0" class="input-search input-sm create-of-row-price" placeholder="0.00" value="${data.price || 0}" style="width:80px; text-align:right; font-size:12px; padding:5px 6px;" />
    </td>
    <td style="text-align:center; vertical-align:top; padding-top:6px;">
      <button type="button" class="btn btn-ghost btn-xs text-danger create-of-del-row-btn" title="Rimuovi questa riga" style="padding:2px 6px; font-weight:bold;">✕</button>
    </td>
  `;

  tr.querySelector('.create-of-del-row-btn')?.addEventListener('click', () => {
    tr.remove();
    updateCreateOfRowsCount();
  });

  tbody.appendChild(tr);
  updateCreateOfRowsCount();
}

function updateCreateOfRowsCount() {
  const tbody = document.getElementById('createOfRowsTbody');
  const badge = document.getElementById('createOfRowsCountBadge');
  if (!tbody || !badge) return;
  const count = tbody.querySelectorAll('tr').length;
  badge.textContent = `${count} ${count === 1 ? 'riga' : 'righe'}`;
}

function closeCreateOfModal() {
  const modalOverlay = document.getElementById('createOfModalOverlay');
  if (modalOverlay) modalOverlay.classList.add('hidden');
  state.createOfCommessaId = null;
}

async function submitCreateOfOrder() {
  const errBox = document.getElementById('createOfErrorBox');
  const submitBtn = document.getElementById('createOfModalSubmitBtn');

  const showError = msg => {
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
    }
  };

  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }

  const commessaId = state.createOfCommessaId;
  if (!commessaId) {
    showError('Nessuna commessa attiva.');
    return;
  }

  const vendorSel = document.getElementById('createOfVendorSelect');
  const idVendor = vendorSel ? vendorSel.value : '';
  const opt = vendorSel?.options[vendorSel.selectedIndex];
  const idContact = opt?.dataset?.contact;
  const vendorName = opt?.dataset?.name || opt?.textContent;

  if (!idVendor || !idContact) {
    showError('Seleziona un fornitore Giobby dall\'elenco.');
    return;
  }

  const reference = document.getElementById('createOfReference')?.value.trim();
  if (!reference) {
    showError('Inserisci il Riferimento Documento (es. CLIENTE - COMMESSA).');
    return;
  }

  const expectedDate = document.getElementById('createOfExpectedDate')?.value || '';
  const odvRef = document.getElementById('createOfOdvRef')?.value.trim() || '';
  const note = document.getElementById('createOfNote')?.value.trim() || '';

  const rows = [];
  const trList = document.querySelectorAll('#createOfRowsTbody tr');
  for (const tr of trList) {
    const code = tr.querySelector('.create-of-row-code')?.value.trim() || '';
    const desc = tr.querySelector('.create-of-row-desc')?.value.trim() || '';
    const qty = parseFloat(tr.querySelector('.create-of-row-qty')?.value) || 0;
    const um = tr.querySelector('.create-of-row-um')?.value.trim().toUpperCase() || 'MQ';
    const price = parseFloat(tr.querySelector('.create-of-row-price')?.value) || 0;
    const materialId = tr.dataset.materialId || null;

    if (desc && qty > 0) {
      rows.push({
        materialId,
        code,
        description: desc,
        quantity: qty,
        um,
        price
      });
    }
  }

  if (rows.length === 0) {
    showError('Inserisci almeno un articolo con descrizione valida e quantità maggiore di zero.');
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span>⏳ Creazione OF su Giobby in corso...</span>';
  }

  try {
    const res = await apiFetch('/api/giobby/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commessaId,
        idVendor,
        idContact,
        vendorName,
        reference,
        expectedDate,
        odvRef,
        note,
        rows
      })
    });

    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Errore durante la creazione dell\'ordine su Giobby.');
    }

    if (data.commessa) {
      const idx = state.commesse.findIndex(c => c.id === data.commessa.id);
      if (idx >= 0) state.commesse[idx] = data.commessa;
    }
    if (data.ofDoc) {
      state.giobbyDocs = state.giobbyDocs || [];
      const dIdx = state.giobbyDocs.findIndex(d => d.id === data.ofDoc.id);
      if (dIdx >= 0) state.giobbyDocs[dIdx] = data.ofDoc;
      else state.giobbyDocs.unshift(data.ofDoc);
    }

    closeCreateOfModal();
    showToast(data.message || 'Ordine Fornitore creato con successo su Giobby!', 'success');

    if (state.activeCommessaId === commessaId && !document.getElementById('commessaModalOverlay').classList.contains('hidden')) {
      openCommessaModal(commessaId);
    }

    renderAll();
  } catch (err) {
    showError(err.message || 'Errore di connessione a Giobby.');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<span>⚡ Invia e Crea OF su Giobby</span>';
    }
  }
}

// ---------------- Modale Creazione DDT (Prelievo Magazzino GIAC 26 & CV ITALWOOD) ----------------
state.createDdtCommessaId = null;
state.createDdtRows = [];

function mapWarehouseStockRecord(it, storageId, storageName, storageBadge) {
  const code = String(it.code || '').trim();
  const desc = String(it.description || '').trim();
  const catObj = classifyWarehouseMaterialCategory(desc, code);
  const key = `${storageId}:${code ? `CODE:${code.toUpperCase()}` : `DESC:${desc.toLowerCase()}`}`;
  return {
    key,
    storageId,
    storageName,
    storageBadge,
    code,
    description: desc,
    uom: String(it.uom || it.um || 'KG').trim().toUpperCase(),
    stock: Number.isFinite(Number(it.stock)) ? Number(it.stock) : 0,
    category: it.category ? { key: String(it.category).toLowerCase(), label: String(it.category), badge: catObj.badge } : catObj
  };
}

function getGiacenza26Catalog() {
  // Visualizza SOLO i prodotti presenti nel magazzino GIACENZA 26 (G26)
  if (Array.isArray(state.giacenza26Stock) && state.giacenza26Stock.length > 0) {
    return state.giacenza26Stock.map(it => mapWarehouseStockRecord(it, 'G26', 'GIACENZA 26', '🏢 GIAC 26'));
  }

  // Fallback: considera SOLO documenti esplicitamente associati a Giacenza 26 (idStorage === 'G26')
  const emDocs = (state.giobbyDocs || []).filter(d => d.doc_type === 'EM');
  const catalogMap = new Map();

  for (const em of emDocs) {
    for (const r of em.rows || []) {
      if (r.idStorage && r.idStorage !== 'G26') continue;
      const code = String(r.code || r.item_code || '').trim();
      const desc = String(r.description || '').trim();
      if (!desc && !code) continue;
      const key = code ? `CODE:${code.toUpperCase()}` : `DESC:${desc.toLowerCase()}`;
      const cur = catalogMap.get(key) || {
        code,
        description: desc,
        uom: String(r.um || r.uom || 'MQ').trim().toUpperCase(),
        stock: 0
      };
      cur.stock += (Number(r.qty) || 0);
      catalogMap.set(key, cur);
    }
  }

  return Array.from(catalogMap.values()).map(it => mapWarehouseStockRecord(it, 'G26', 'GIACENZA 26', '🏢 GIAC 26'));
}

function getItalwoodCatalog() {
  // Visualizza SOLO i prodotti presenti nel magazzino CV ITALWOOD NUOVO (CCIW)
  if (Array.isArray(state.italwoodStock) && state.italwoodStock.length > 0) {
    return state.italwoodStock.map(it => mapWarehouseStockRecord(it, 'CCIW', 'CV ITALWOOD NUOVO', '🌲 CV ITALWOOD'));
  }

  // Fallback: considera SOLO documenti esplicitamente associati a CV ITALWOOD NUOVO (idStorage === 'CCIW')
  const emDocs = (state.giobbyDocs || []).filter(d => d.doc_type === 'EM');
  const catalogMap = new Map();

  for (const em of emDocs) {
    for (const r of em.rows || []) {
      if (r.idStorage !== 'CCIW') continue;
      const code = String(r.code || r.item_code || '').trim();
      const desc = String(r.description || '').trim();
      if (!desc && !code) continue;
      const key = code ? `CODE:${code.toUpperCase()}` : `DESC:${desc.toLowerCase()}`;
      const cur = catalogMap.get(key) || {
        code,
        description: desc,
        uom: String(r.um || r.uom || 'MQ').trim().toUpperCase(),
        stock: 0
      };
      cur.stock += (Number(r.qty) || 0);
      catalogMap.set(key, cur);
    }
  }

  return Array.from(catalogMap.values()).map(it => mapWarehouseStockRecord(it, 'CCIW', 'CV ITALWOOD NUOVO', '🌲 CV ITALWOOD'));
}

function getWarehouseStockCatalogs() {
  return {
    g26: getGiacenza26Catalog(),
    cciw: getItalwoodCatalog()
  };
}

function classifyWarehouseMaterialCategory(text, code = '') {
  const full = `${code || ''} ${text || ''}`.toLowerCase();
  const c = String(code || '').toUpperCase().trim();

  // 1. Profilo / Soglie / Giunti / Scivoli (prima di colla/battiscopa per gestire 'scivolo adesivo', 'profilo autoadesivo', 'angolare')
  if (/(profil|giunt|sogli|scivol|dilataz|dislivell|angolar|raccord|piattin|procover|prowalk|profloor|coprigiunt)/i.test(full) ||
      /^(pro|prpro|prog|prob|c\/4|z\/4|sil 30p|base 36)/i.test(c)) {
    return { key: 'profilo', label: 'Profili / Giunti / Soglie', badge: '📐' };
  }

  // 2. Battiscopa / Zoccolino
  if (/(battiscopa|zoccolin|zoccol|becco civetta|bordo quadro|coprimarmo|prbat|btsm|batriv|prbtsm)/i.test(full) ||
      /^(bat|prbat|prbtsm|\d+btsm|batriv)/i.test(c)) {
    return { key: 'battiscopa', label: 'Battiscopa', badge: '📏' };
  }

  // 3. Colla / Collante / Adesivo per posa pavimenti
  if (/(colla|collant|adesiv|adesiver|tovcol|ultrabond|adecon|silanic)/i.test(full) ||
      /^(colbic|colmon|prcol|007tov)/i.test(c) ||
      c.includes('COLLA')) {
    return { key: 'colla', label: 'Colle / Collanti', badge: '🧪' };
  }

  // 4. Decking / WPC / Outdoor
  if (/(decking|wpc|outdoor|estern)/i.test(full) || /^(dec|wpc)/i.test(c)) {
    return { key: 'decking', label: 'Decking / WPC Outdoor', badge: '🏡' };
  }

  // 5. SPC / LVT / Vinilico / Laminato
  if (/(spc|lvt|laminat|vinilic|grit)/i.test(full) || /^(spc|lvt)/i.test(c)) {
    return { key: 'spc_laminato', label: 'SPC / LVT / Laminati', badge: '🧱' };
  }

  // 6. Materassino / Barriera vapore / Nylon
  if (/(materassin|barriera vapore|polietilene|sottomanto|nylon)/i.test(full)) {
    return { key: 'materassino', label: 'Materassino / Isolanti', badge: '🛡️' };
  }

  // 7. Parquet / Doga legno (dimensioni tipiche es. 11/4x70 o parole parquet/plank/massello/spina/tradizione)
  const isWoodFloor = /(parquet|plank|massello|prefinit|spina\s*\d+|spina pesce|ungherese|multistrato|lamparquet|liston|tavola|tradizione|\d+[\/x]\d+x\d+)/i.test(full) ||
    /^(pla|par|spina)/i.test(c);

  // 8. Finitura / Vernice / Chimici / Detergenti / Cere / Trattamenti / Stucco / Primer
  // (esclude parquet verniciati con lavorazione di finitura superficiale)
  if ((/(vernic|olio|cera|polish|deterg|primer|fondo|stucc|silicon|sigillant|ecostar|pulitor|ceratur|idrorepellent)/i.test(full) ||
       /^(ver|prdet|verfin|verman|polifilm|legastucco)/i.test(c)) && !isWoodFloor) {
    return { key: 'finitura_chimici', label: 'Vernici / Finiture / Chimici', badge: '🪣' };
  }

  // 9. Parquet generico o per essenza di legno
  if (isWoodFloor || /(rovere|teak|noce|iroko|doussie|olmo|frassino|castagno|larice|abete|legno)/i.test(full)) {
    return { key: 'parquet', label: 'Parquet / Legno', badge: '🪵' };
  }

  return { key: 'altro', label: 'Articoli Magazzino', badge: '📦' };
}

function tokenizeForGiacMatching(text) {
  if (!text) return [];
  const stopWords = new Set(['e', 'ed', 'di', 'da', 'a', 'in', 'con', 'su', 'per', 'tra', 'fra', 'il', 'lo', 'la', 'i', 'gli', 'le', 'un', 'uno', 'una', 'del', 'della', 'dei', 'delle', 'al', 'alla', 'ai', 'alle', 'dal', 'dalla', 'dai', 'dalle', 'nel', 'nella', 'nei', 'nelle', 'sul', 'sulla', 'sui', 'sulle', 'mm', 'cm', 'mt', 'pz', 'mq', 'ml', 'nr', 'kg', 'lt', 'qta', 'cod']);
  return String(text)
    .toLowerCase()
    .replace(/[^\w\s\d]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !stopWords.has(w));
}

function findRelevantGiacenzaProducts(queryText, catalog, limit = 12) {
  if (!Array.isArray(catalog) || catalog.length === 0) return [];
  const qLower = String(queryText || '').toLowerCase().trim();
  const qCat = classifyWarehouseMaterialCategory(queryText);
  const qTokens = tokenizeForGiacMatching(queryText);

  // Se la query individua una categoria specifica (es. 'colla', 'battiscopa', 'profilo', 'finitura_chimici', ecc.)
  // isoliamo i candidati che appartengono rigorosamente a quella categoria (o categoria non specificata 'altro')
  const isSpecificCat = qCat.key && qCat.key !== 'altro';

  const scored = [];

  for (const item of catalog) {
    const itemCatKey = item.category?.key || 'altro';

    // Se la query cerca esplicitamente una categoria specifica, escludiamo categorie incompatibili!
    // Ad esempio: se la query è 'colla', escludiamo categoricamente vernici, profili, battiscopa, parquet.
    if (isSpecificCat && itemCatKey !== qCat.key && itemCatKey !== 'altro') {
      continue;
    }

    const targetText = `${item.code || ''} ${item.description || ''}`.toLowerCase();
    const targetTokens = new Set(tokenizeForGiacMatching(targetText));

    let matchedCount = 0;
    let score = 0;

    for (const token of qTokens) {
      if (targetTokens.has(token)) {
        matchedCount++;
        score += Math.max(3, Math.min(token.length, 9));
      } else if (targetText.includes(token) && token.length >= 3) {
        matchedCount += 0.5;
        score += 2;
      }
    }

    // Forte boost (+25 punti) se il prodotto appartiene alla categoria richiesta dall'utente
    if (isSpecificCat && itemCatKey === qCat.key) {
      score += 25;
    }

    // Boost aggiuntivo (+20 punti) se il prodotto è effettivamente presente a terra con giacenza positiva
    if (item.stock > 0) {
      score += 20;
    }

    if (matchedCount > 0 || (isSpecificCat && itemCatKey === qCat.key) || item.stock > 0) {
      if (qTokens.length > 0) {
        score += (matchedCount / qTokens.length) * 15;
      }
      if (item.code && qLower.includes(item.code.toLowerCase())) score += 25;
      if (qLower.length > 5 && targetText.includes(qLower)) score += 30;

      scored.push({
        ...item,
        score: Math.round(score * 10) / 10
      });
    }
  }

  // Ordina per pertinenza (score) e secondariamente per disponibilità/giacenza
  scored.sort((a, b) => b.score - a.score || b.stock - a.stock);

  if (scored.length > 0) {
    return scored.slice(0, limit);
  }

  // Fallback se nessun prodotto trovato con filtro stretto:
  // Se era una categoria specifica, riprova cercando tra gli articoli di quella categoria
  if (isSpecificCat) {
    const sameCat = catalog.filter(it => (it.category?.key || '') === qCat.key);
    if (sameCat.length > 0) {
      sameCat.sort((a, b) => b.stock - a.stock);
      return sameCat.slice(0, limit);
    }
  }

  return catalog.slice(0, limit);
}

function findCommessaEmForMaterial(mat, commessa) {
  if (!mat || !commessa) return null;
  if (isPureServiceOrNoteLine(mat.description, mat.item_code, mat.qty_oc)) return null;
  const commessaEmDocs = getCommessaDocs(commessa, 'EM').map(x => x.doc);
  const allDocs = state.giobbyDocs || [];

  const matDesc = String(mat.description || '').toLowerCase();
  const matCode = String(mat.item_code || '').trim().toLowerCase();
  const isBatt = /battiscop|\bbatt\b|zoccol/i.test(matDesc);
  const isParq = /parquet|plank|legno|massell|spina|spc|lvt|pavimento/i.test(matDesc);

  const scoreEmRow = r => {
    if (!r) return -1;
    const rDesc = String(r.description || '').toLowerCase();
    const rCode = String(r.code || r.item_code || '').trim().toLowerCase();
    if (/^riferimento a od[va]/i.test(rDesc.trim())) return -1;
    if (rDesc.includes('campione')) return 1;

    let score = 0;
    if (matCode && rCode && (matCode === rCode || rCode.includes(matCode))) score += 50;

    // Se il materiale della commessa è un battiscopa, pretendiamo che la riga parli di battiscopa
    if (isBatt) {
      if (rDesc.includes('batt') || rCode.includes('batt') || rDesc.includes('zoccol')) {
        score += 35;
      } else {
        return -1; // Incompatibile
      }
    } else if (rDesc.includes('batt') || rCode.includes('batt')) {
      // Se il materiale NON è un battiscopa, ma la riga dell'EM È un battiscopa, escludila!
      return -1;
    }

    if (isParq) {
      if (/parquet|plank|legno|massell|spina|spc|lvt|pavimento/i.test(rDesc) || /parq|spc/i.test(rCode)) {
        score += 30;
      }
    }

    const matWords = matDesc.split(/\s+/).filter(w => w.length >= 3);
    let matchedWords = 0;
    for (const w of matWords) {
      if (rDesc.includes(w) || rCode.includes(w)) {
        score += 10;
        matchedWords++;
      }
    }

    if (score === 0 && matchedWords === 0 && !matCode) return -1;
    return score;
  };

  const pickBestRow = doc => {
    const validRows = (doc.rows || []).filter(r => !/^riferimento a od[va]/i.test(String(r.description || '').trim()) && Number(r.qty) > 0);
    if (validRows.length === 0) return null;
    let best = null;
    let bestScore = 0;
    for (const r of validRows) {
      const s = scoreEmRow(r);
      if (s > bestScore) {
        best = r;
        bestScore = s;
      }
    }
    // Considera valido solo se la pertinenza supera la soglia minima
    return bestScore >= 10 ? best : null;
  };

  // 1. Priorità: se il materiale ha già il linked_em_id assegnato, verifica che la riga corrisponda davvero
  if (mat.linked_em_id) {
    const doc = allDocs.find(d => d.id === mat.linked_em_id || d.giobby_id === mat.linked_em_id) ||
                commessaEmDocs.find(d => d.id === mat.linked_em_id || d.giobby_id === mat.linked_em_id);
    if (doc) {
      const row = pickBestRow(doc);
      if (row) return { doc, row };
    }
  }

  // 2. Cerca tra tutti i documenti EM associati alla commessa
  for (const doc of commessaEmDocs) {
    const row = pickBestRow(doc);
    if (row && scoreEmRow(row) >= 15) {
      return { doc, row };
    }
  }

  // 3. Fallback su tutti gli EM di Giobby con reference contenente quote_code o cliente
  const qCode = String(commessa.quote_code || '').toUpperCase().trim();
  const cName = String(commessa.client_name || '').toUpperCase().trim();
  const candidateDocs = allDocs.filter(d => {
    if (d.doc_type !== 'EM') return false;
    const ref = String(d.reference || '').toUpperCase();
    return (qCode && ref.includes(qCode)) || (cName && ref.includes(cName));
  });

  for (const doc of candidateDocs) {
    const row = pickBestRow(doc);
    if (row && scoreEmRow(row) >= 15) {
      return { doc, row };
    }
  }

  return null;
}

async function openCreateDdtModal(commessaId) {
  try {
    const c = state.commesse.find(item => item.id === commessaId);
    if (!c) {
      showToast('Commessa non trovata.', 'error');
      return;
    }

    state.createDdtCommessaId = c.id;

    const titleEl = document.getElementById('createDdtModalTitle');
    const badgeEl = document.getElementById('createDdtCommessaBadge');
    if (titleEl) titleEl.textContent = '🚚 Prepara DDT di Uscita Merce (GIAC 26 / CV ITALWOOD)';
    if (badgeEl) badgeEl.textContent = `${c.quote_code || c.id} — ${c.client_name}`;

    const errBox = document.getElementById('createDdtErrorBox');
    if (errBox) {
      errBox.textContent = '';
      errBox.classList.add('hidden');
    }

    const quickEmBox = document.getElementById('createDdtQuickEmBox');
    if (quickEmBox) quickEmBox.classList.add('hidden');
    const emSearchInp = document.getElementById('createDdtEmSearchInput');
    if (emSearchInp) emSearchInp.value = '';
    const emResultsEl = document.getElementById('createDdtEmSearchResults');
    if (emResultsEl) emResultsEl.innerHTML = '';

    // Precompila campi di testata
    const custInp = document.getElementById('createDdtCustomer');
    if (custInp) custInp.value = c.client_name || '';

    const refInp = document.getElementById('createDdtReference');
    if (refInp) {
      refInp.value = `${c.client_name} - ${c.quote_code || c.id}`.trim();
    }

    const dateInp = document.getElementById('createDdtDocDate');
    if (dateInp) {
      dateInp.value = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome' }).format(new Date());
    }

    // Cerca indirizzo cantiere da documenti (OC/DDT/Genesy)
    const destInp = document.getElementById('createDdtDestAddress');
    if (destInp) {
      const ocDoc = getCommessaDocs(c, 'OC')[0]?.doc;
      destInp.value = ocDoc?.dest_address || c.site_address || '';
    }

    // Carica entrambi i cataloghi dei magazzini autorizzati al prelievo
    const g26Catalog = getGiacenza26Catalog();
    const cciwCatalog = getItalwoodCatalog();

    const whStockMap = new Map();
    for (const art of [...g26Catalog, ...cciwCatalog]) {
      whStockMap.set(art.key, art);
      if (art.code) whStockMap.set(`${art.storageId}:CODE:${art.code.toUpperCase()}`, art);
      if (art.description) whStockMap.set(`${art.storageId}:DESC:${art.description.toLowerCase()}`, art);
    }

    const ddtDocs = getCommessaDocs(c, 'DDT').map(x => x.doc);
    const alreadyDdtQtyMap = new Map();
    for (const d of ddtDocs) {
      if (!d || !Array.isArray(d.rows)) continue;
      for (const r of d.rows) {
        const codeKey = String(r.code || r.item_code || '').trim().toUpperCase();
        const descKey = String(r.description || '').trim().toLowerCase();
        const key = codeKey ? `CODE:${codeKey}` : `DESC:${descKey}`;
        const cur = alreadyDdtQtyMap.get(key) || 0;
        alreadyDdtQtyMap.set(key, cur + (Number(r.qty) || 0));
      }
    }

    const whSelect = document.getElementById('createDdtWarehouse');
    if (whSelect) {
      whSelect.value = state.createDdtWarehouseFilter || 'ALL';
    }

    state.createDdtRows = [];
    const commessaMaterials = (c.materials || []).filter(m => !m.is_excluded && !isPureServiceOrNoteLine(m.description, m.item_code, m.qty_oc));
    const assignedEmRowKeys = new Set();

    if (commessaMaterials.length > 0) {
      for (const mat of commessaMaterials) {
        let code = String(mat.item_code || '').trim();
        let desc = String(mat.description || '').trim();
        const codeUpper = code ? code.toUpperCase() : null;
        const descLower = desc ? desc.toLowerCase() : null;

        // Cerca se esiste un'Entrata Merci fornitore corrispondente all'articolo della commessa
        const emMatch = findCommessaEmForMaterial(mat, c);
        let emDocInfo = null;

        if (emMatch) {
          const { doc: emDoc, row: emRow } = emMatch;
          const emRowKey = `${emDoc.id}:${emRow.code || emRow.description}`;
          if (!assignedEmRowKeys.has(emRowKey)) {
            assignedEmRowKeys.add(emRowKey);

            const docNum = emDoc.doc_number || emDoc.giobby_id || '';
            const docDateStr = emDoc.doc_date ? formatDateIt(emDoc.doc_date) : '';
            const supplier = emDoc.contact_name || '';
            const emRowCode = String(emRow.code || emRow.item_code || mat.item_code || '').trim();
            const emRowDesc = String(emRow.description || mat.description || '').trim();
            const emQty = Number(emRow.qty) || Number(mat.qty_em) || (Number(mat.qty_oc) || 1);
            const emUom = String(emRow.um || emRow.uom || mat.uom || 'MQ').trim().toUpperCase();

            // I prodotti con OF ed EM fornitore vengono registrati e codificati nel Magazzino Base di Giobby (MB)
            const emStorageId = 'MB';
            const emStorageName = 'MAGAZZINO BASE PR';
            const emStorageBadge = '🏢 MAG. BASE';

            emDocInfo = {
              docId: emDoc.id,
              docNumber: docNum,
              docDate: docDateStr,
              supplier,
              code: emRowCode,
              description: emRowDesc,
              qty: emQty,
              uom: emUom,
              storageId: emStorageId,
              storageName: emStorageName,
              storageBadge: emStorageBadge
            };

            // Precompila codice con quello dell'EM se disponibile
            if (emRowCode) code = emRowCode;

            // Precompila descrizione con la dicitura pulita dell'articolo (senza estremi documento o fornitore)
            if (emRowDesc) {
              desc = emRowDesc;
            }
          }
        }

        // Riconoscimento categoria e calcolo proposte attinenti separate per GIAC 26 e CV ITALWOOD
        const catInfo = classifyWarehouseMaterialCategory(`${code} ${desc}`, code);
        const g26Proposals = findRelevantGiacenzaProducts(`${code} ${desc}`, g26Catalog, 10);
        const cciwProposals = findRelevantGiacenzaProducts(`${code} ${desc}`, cciwCatalog, 10);

        let matchedItem = null;
        if (!emDocInfo) {
          // Escludi codici interni Genesy (come PRD-) dalla ricerca esatta su Giobby
          const isGenesyCode = /^PRD-\d+/i.test(codeUpper);
          if (codeUpper && !isGenesyCode) {
            matchedItem = g26Catalog.find(item => item.code && item.code.toUpperCase() === codeUpper) ||
                          cciwCatalog.find(item => item.code && item.code.toUpperCase() === codeUpper) || null;
          }
          if (!matchedItem && descLower) {
            matchedItem = g26Catalog.find(item => item.description.toLowerCase() === descLower) ||
                          cciwCatalog.find(item => item.description.toLowerCase() === descLower) || null;
          }
          if (!matchedItem) {
            const topG26 = g26Proposals[0];
            const topCciw = cciwProposals[0];
            if (topG26 && topG26.score >= 12 && (!topCciw || topG26.score >= topCciw.score)) {
              matchedItem = topG26;
            } else if (topCciw && topCciw.score >= 12) {
              matchedItem = topCciw;
            }
          }

          // Se è stato individuato un articolo attinente di magazzino, compila codice e descrizione reali di magazzino
          if (matchedItem) {
            code = matchedItem.code;
            desc = matchedItem.description;
          }
        }

        const selectedStorageId = emDocInfo 
          ? emDocInfo.storageId 
          : (matchedItem ? matchedItem.storageId : (state.createDdtWarehouseFilter === 'CCIW' ? 'CCIW' : 'G26'));
        const selectedStorageName = emDocInfo
          ? emDocInfo.storageName
          : (selectedStorageId === 'CCIW' ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26');
        const selectedStorageBadge = emDocInfo
          ? emDocInfo.storageBadge
          : (selectedStorageId === 'CCIW' ? '🌲 CV ITALWOOD' : '🏢 GIAC 26');

        let stockQty = 0;
        if (emDocInfo) {
          stockQty = emDocInfo.qty;
        } else if (matchedItem) {
          stockQty = matchedItem.stock;
        } else if (mat.qty_em && Number(mat.qty_em) > 0) {
          stockQty = Number(mat.qty_em);
        } else if (mat.source_type === 'warehouse' && mat.is_ready) {
          stockQty = Number(mat.qty_oc) || 1;
        }

        let ddtEvased = 0;
        const codeKey = codeUpper ? `CODE:${codeUpper}` : null;
        const descKey = descLower ? `DESC:${descLower}` : null;
        if (codeKey && alreadyDdtQtyMap.has(codeKey)) {
          ddtEvased = alreadyDdtQtyMap.get(codeKey);
        } else if (descKey && alreadyDdtQtyMap.has(descKey)) {
          ddtEvased = alreadyDdtQtyMap.get(descKey);
        } else if (mat.qty_ddt) {
          ddtEvased = Number(mat.qty_ddt);
        }

        const reqQty = mat.qty_oc !== null && mat.qty_oc !== undefined ? Number(mat.qty_oc) : (Number(mat.qty_of) || 1);
        const residualReq = Math.max(0, Math.round((reqQty - ddtEvased) * 1000) / 1000);

        const availableInGiac = Math.round((stockQty - ddtEvased) * 1000) / 1000;

        let status = 'missing';
        if (emDocInfo) {
          status = 'available';
        } else if (availableInGiac >= residualReq && residualReq > 0) {
          status = 'available';
        } else if (availableInGiac > 0) {
          status = 'partial';
        } else if (availableInGiac < 0) {
          status = 'negative';
        } else if (availableInGiac === 0 && matchedItem) {
          status = 'zero';
        } else {
          status = 'missing';
        }

        // Q.tà DDT di default: corrisponde alla quantità dell'EM associata (se presente), altrimenti al fabbisogno o giacenza
        const proposedQty = (emDocInfo && Number(emDocInfo.qty) > 0)
          ? Number(emDocInfo.qty)
          : (residualReq || (availableInGiac > 0 ? availableInGiac : 1));

        state.createDdtRows.push({
          id: 'ROW_' + Math.random().toString(36).substring(2, 9),
          materialId: mat.id,
          originalCode: mat.item_code || '',
          originalDesc: mat.description || '',
          code,
          description: desc,
          categoryInfo: catInfo,
          emDocInfo,
          storageId: selectedStorageId,
          storageName: selectedStorageName,
          storageBadge: selectedStorageBadge,
          uom: String(emDocInfo?.uom || matchedItem?.uom || mat.uom || 'MQ').trim().toUpperCase(),
          reqQty,
          availableInGiac,
          status,
          qty: Math.max(0.001, proposedQty),
          include: true,
          manual: false,
          selectedGiacKey: emDocInfo ? `EM:${emDocInfo.docId}` : (matchedItem?.key || ''),
          g26Proposals,
          cciwProposals
        });
      }
    } else {
      addCreateDdtRow();
    }

    renderCreateDdtRows();
    updateCreateDdtTotals();

    const modalOverlay = document.getElementById('createDdtModalOverlay');
    if (modalOverlay) modalOverlay.classList.remove('hidden');
  } catch (err) {
    console.error('Errore apertura modale creazione DDT:', err);
    showToast('Errore durante l\'apertura della modale DDT: ' + (err.message || err), 'error');
  }
}

function renderWarehouseProposalOptions(row, selectedFilter = 'ALL') {
  const g26Catalog = getGiacenza26Catalog();
  const cciwCatalog = getItalwoodCatalog();

  const g26Items = Array.isArray(row.g26Proposals) && row.g26Proposals.length > 0
    ? row.g26Proposals
    : g26Catalog.slice(0, 10);

  const cciwItems = Array.isArray(row.cciwProposals) && row.cciwProposals.length > 0
    ? row.cciwProposals
    : cciwCatalog.slice(0, 10);

  const renderOpt = p => {
    const isSelected = row.selectedGiacKey === p.key;
    const stockIcon = p.stock > 0 ? '🟢' : p.stock < 0 ? '🟠' : '⚪';
    const stockText = p.stock > 0 ? `+${p.stock}` : `${p.stock}`;
    const codePart = p.code ? `[${escapeHtml(p.code)}] ` : '';
    const badgePart = p.category?.badge ? `${p.category.badge} ` : '';
    return `<option value="${escapeHtml(p.key)}" ${isSelected ? 'selected' : ''}>${stockIcon} ${badgePart}${codePart}${escapeHtml(p.description.slice(0, 52))} (Giac: ${stockText} ${p.uom})</option>`;
  };

  const g26Opts = g26Items.map(renderOpt).join('');
  const cciwOpts = cciwItems.map(renderOpt).join('');

  // Raccogli TUTTI i documenti Entrata Merci (EM) collegati alla commessa corrente
  const commessa = state.commesse.find(c => c.id === state.createDdtCommessaId);
  const commessaEmDocs = commessa ? getCommessaDocs(commessa, 'EM').map(x => x.doc) : [];

  let emOptionsHtml = '';
  if (commessaEmDocs.length > 0) {
    const opts = [];
    for (const emDoc of commessaEmDocs) {
      const docNum = emDoc.doc_number || emDoc.giobby_id || '';
      const docDateStr = emDoc.doc_date ? formatDateIt(emDoc.doc_date) : '';
      const supplier = emDoc.contact_name || '';
      const validRows = (emDoc.rows || []).filter(r => !/^riferimento a od[va]/i.test(String(r.description || '').trim()) && Number(r.qty) > 0);

      validRows.forEach((r, rIdx) => {
        const optVal = `EM:${emDoc.id}:${rIdx}`;
        const isSelected = row.selectedGiacKey === optVal || 
          (row.emDocInfo && row.emDocInfo.docId === emDoc.id && (row.emDocInfo.code ? row.emDocInfo.code === r.code : row.emDocInfo.description === r.description));
        const codePart = r.code ? `[${escapeHtml(r.code)}] ` : '';
        opts.push(`<option value="${optVal}" ${isSelected ? 'selected' : ''}>
          🟢 🚚 ${codePart}${escapeHtml(r.description.slice(0, 48))} (EM ${escapeHtml(docNum)}${docDateStr ? ` del ${docDateStr}` : ''} - ${escapeHtml(supplier)} - Arrivati: ${r.qty} ${escapeHtml(r.um || 'MQ')} - Mag. Base MB)
        </option>`);
      });
    }
    if (opts.length > 0) {
      emOptionsHtml = `<optgroup label="🚚 Tutte le Entrate Merci (EM) della Commessa (Magazzino Base MB)">
        ${opts.join('')}
      </optgroup>`;
    }
  }

  let html = `<option value="">-- Seleziona o cambia articolo / EM --</option>`;
  if (row.emDocInfo) {
    html += `<option value="NO_EM">❌ Rimuovi collegamento EM (Usa articolo da magazzino / libero)</option>`;
  }
  html += emOptionsHtml;

  if (selectedFilter === 'ALL' || selectedFilter === 'G26') {
    html += `<optgroup label="🏢 GIACENZA 26 (GIAC 26) — ${g26Items.length} prodotti disponibili">
      ${g26Opts}
    </optgroup>`;
  }

  if (selectedFilter === 'ALL' || selectedFilter === 'CCIW') {
    html += `<optgroup label="🌲 CV ITALWOOD NUOVO (CCIW) — ${cciwItems.length} prodotti disponibili">
      ${cciwOpts}
    </optgroup>`;
  }

  return html;
}

function renderCreateDdtRows() {
  const tbody = document.getElementById('createDdtRowsTbody');
  if (!tbody) return;

  if (state.createDdtRows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:18px; color:var(--text-muted);">Nessun articolo inserito. Clicca su "+ Aggiungi Articolo Manuale" per inserire un articolo.</td></tr>';
    return;
  }

  const currentWhFilter = state.createDdtWarehouseFilter || 'ALL';

  tbody.innerHTML = state.createDdtRows.map((row, idx) => {
    const isMb = row.storageId === 'MB';
    const isCciw = row.storageId === 'CCIW';
    const whTag = isMb ? '🏢 MAG. BASE' : (isCciw ? '🌲 CV ITALWOOD' : '🏢 GIAC 26');
    const whTagStyle = isMb
      ? 'background:#f5f3ff; color:#6d28d9; border:1px solid #ddd6fe;'
      : (isCciw 
        ? 'background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0;' 
        : 'background:#eff6ff; color:#1e40af; border:1px solid #bfdbfe;');

    let statusBadgeHtml = '';
    if (row.status === 'available') {
      statusBadgeHtml = `<span class="create-ddt-status-badge create-ddt-badge-available" title="Articolo presente a terra nel magazzino ${escapeHtml(row.storageName)}">🟢 A terra: ${row.availableInGiac} ${escapeHtml(row.uom)}</span>`;
    } else if (row.status === 'partial') {
      statusBadgeHtml = `<span class="create-ddt-status-badge create-ddt-badge-partial" title="Articolo con giacenza parziale nel magazzino ${escapeHtml(row.storageName)}">🟡 Parz: ${row.availableInGiac} su ${row.reqQty}</span>`;
    } else if (row.status === 'negative') {
      statusBadgeHtml = `<span class="create-ddt-status-badge create-ddt-badge-negative" title="Giacenza negativa nel magazzino ${escapeHtml(row.storageName)} (scarico consentito)">🟠 Giac. Negativa: ${row.availableInGiac} ${escapeHtml(row.uom)}</span>`;
    } else if (row.status === 'zero') {
      statusBadgeHtml = `<span class="create-ddt-status-badge create-ddt-badge-zero" title="Giacenza a zero nel magazzino ${escapeHtml(row.storageName)} (scarico consentito)">⚪ Giacenza 0 ${escapeHtml(row.uom)}</span>`;
    } else if (row.status === 'manual') {
      statusBadgeHtml = `<span class="create-ddt-status-badge create-ddt-badge-manual" title="Articolo inserito manualmente">⚪ Manuale</span>`;
    } else {
      statusBadgeHtml = `<span class="create-ddt-status-badge create-ddt-badge-missing" title="Non a terra nei magazzini GIAC 26 / CV ITALWOOD">🔴 Non a terra</span>`;
    }

    const isExcluded = !row.include;
    const reqText = row.reqQty !== undefined && row.reqQty !== null ? `${row.reqQty} ${escapeHtml(row.uom)}` : '—';
    const proposalOptionsHtml = renderWarehouseProposalOptions(row, currentWhFilter);

    return `<tr class="${isExcluded ? 'create-ddt-row-excluded' : ''}" data-row-id="${row.id}">
      <td style="text-align:center; vertical-align:top; padding-top:10px;">
        <input type="checkbox" class="ddt-row-include" data-row-idx="${idx}" ${row.include ? 'checked' : ''} title="Includi questo articolo nel DDT (scarico consentito anche su giacenze negative)" />
      </td>
      <td style="vertical-align:top;">
        <input type="text" class="input-search input-sm ddt-row-code" data-row-idx="${idx}" value="${escapeHtml(row.code || '')}" placeholder="Cod. art." style="width:100%; font-family:var(--mono); font-size:11.5px; font-weight:700;" />
      </td>
      <td style="vertical-align:top;">
        <input type="text" class="input-search input-sm ddt-row-desc" data-row-idx="${idx}" value="${escapeHtml(row.description || '')}" placeholder="Descrizione materiale..." style="width:100%; font-size:12px; font-weight:600;" required />
        ${row.emDocInfo ? `
          <div class="create-ddt-em-banner" style="margin-top:4px; font-size:11px; padding:3px 8px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:4px; color:#1e40af; display:flex; align-items:center; justify-content:space-between; gap:6px;">
            <div style="display:flex; align-items:center; gap:6px;">
              <span style="font-size:13px;">🚚</span>
              <span><strong>Entrata Merci:</strong> EM N° <strong>${escapeHtml(row.emDocInfo.docNumber)}</strong>${row.emDocInfo.docDate ? ` del <strong>${escapeHtml(row.emDocInfo.docDate)}</strong>` : ''} — <em>${escapeHtml(row.emDocInfo.supplier)}</em> (Arrivati: <strong>${row.emDocInfo.qty} ${escapeHtml(row.emDocInfo.uom)}</strong>)</span>
            </div>
            <a href="javascript:void(0)" class="doc-badge doc-badge-em" data-doc-id="${escapeHtml(row.emDocInfo.docId)}" style="font-size:10px; font-weight:700; text-decoration:none; padding:2px 6px; cursor:pointer; background:#dbeafe; color:#1e40af; border-radius:3px;" title="Passa sopra per anteprima completa o clicca per verificare su Giobby">
              👁️ Verifica EM ↗
            </a>
          </div>
        ` : ''}
        <div class="create-ddt-proposal-box" style="display:flex; align-items:center; gap:6px; margin-top:4px;">
          <span class="badge" style="font-size:10px; font-weight:700; white-space:nowrap; ${whTagStyle}">
            ${whTag}
          </span>
          <select class="create-ddt-proposal-select ddt-row-proposal-select" data-row-idx="${idx}" style="flex:1;" title="Seleziona o cambia prodotto attinente dai magazzini GIAC 26 o CV ITALWOOD (liste separate)">
            ${proposalOptionsHtml}
          </select>
        </div>
      </td>
      <td style="text-align:right; font-size:11.5px; color:var(--text-muted); font-weight:600; vertical-align:top; padding-top:10px;">
        ${reqText}
      </td>
      <td style="vertical-align:top;">
        <div style="display:flex; flex-direction:column; gap:2px;">
          ${row.emDocInfo && row.selectedGiacKey && row.selectedGiacKey.startsWith('EM:') ? `
            <div>
              <span class="create-ddt-status-badge create-ddt-badge-available doc-badge doc-badge-em" data-doc-id="${escapeHtml(row.emDocInfo.docId)}" style="background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; cursor:pointer;" title="Merce ricevuta con EM N° ${escapeHtml(row.emDocInfo.docNumber)}: passa il mouse per anteprima o clicca per aprire su Giobby">
                🟢 Da EM ${escapeHtml(row.emDocInfo.docNumber)}: ${row.availableInGiac} ${escapeHtml(row.uom)} ↗
              </span>
            </div>
            <span style="font-size:10px; color:var(--text-muted); font-weight:600;">${escapeHtml(row.emDocInfo.supplier)} · ${escapeHtml(row.storageName)}</span>
          ` : `
            <div>${statusBadgeHtml}</div>
            <span style="font-size:10px; color:var(--text-muted); font-weight:600;">${escapeHtml(row.storageName || (isCciw ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26'))}</span>
          `}
        </div>
      </td>
      <td style="text-align:right; vertical-align:top;">
        <input type="number" step="any" min="0.001" class="input-search input-sm ddt-row-qty" data-row-idx="${idx}" value="${row.qty}" style="width:100%; text-align:right; font-weight:700; font-size:12.5px;" ${isExcluded ? 'disabled' : ''} title="Quantità da scaricare con DDT (scarico consentito anche con giacenza negativa)" />
      </td>
      <td style="vertical-align:top;">
        <input type="text" class="input-search input-sm ddt-row-uom" data-row-idx="${idx}" value="${escapeHtml(row.uom || 'MQ')}" style="width:100%; text-transform:uppercase; font-size:11.5px; font-weight:600;" />
      </td>
      <td style="text-align:center; vertical-align:top; padding-top:6px;">
        <button type="button" class="btn btn-ghost btn-xs create-ddt-del-row-btn" data-del-row-idx="${idx}" title="Rimuovi riga dal DDT" style="color:#ef4444; padding:2px 6px;">✕</button>
      </td>
    </tr>`;
  }).join('');

  tbody.querySelectorAll('.ddt-row-include').forEach(cb => {
    cb.addEventListener('change', e => {
      const idx = Number(e.target.dataset.rowIdx);
      state.createDdtRows[idx].include = e.target.checked;
      renderCreateDdtRows();
      updateCreateDdtTotals();
    });
  });

  tbody.querySelectorAll('.ddt-row-proposal-select').forEach(sel => {
    sel.addEventListener('change', e => {
      const idx = Number(e.target.dataset.rowIdx);
      const chosenKey = e.target.value;
      if (!chosenKey) return;

      if (chosenKey === 'NO_EM') {
        state.createDdtRows[idx].emDocInfo = null;
        state.createDdtRows[idx].code = state.createDdtRows[idx].originalCode || '';
        state.createDdtRows[idx].description = state.createDdtRows[idx].originalDesc || state.createDdtRows[idx].description.replace(/\s*\[EM\s+[^\]]+\]/gi, '');
        state.createDdtRows[idx].selectedGiacKey = '';
        state.createDdtRows[idx].storageId = state.createDdtWarehouseFilter === 'CCIW' ? 'CCIW' : 'G26';
        state.createDdtRows[idx].storageName = state.createDdtWarehouseFilter === 'CCIW' ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26';
        state.createDdtRows[idx].storageBadge = state.createDdtWarehouseFilter === 'CCIW' ? '🌲 CV ITALWOOD' : '🏢 GIAC 26';
        state.createDdtRows[idx].status = 'manual';
        if (state.createDdtRows[idx].reqQty) {
          state.createDdtRows[idx].qty = state.createDdtRows[idx].reqQty;
        }
        renderCreateDdtRows();
        updateCreateDdtTotals();
        return;
      }

      // Se selezionata una specifica Entrata Merci (EM)
      if (chosenKey.startsWith('EM:')) {
        const parts = chosenKey.split(':');
        const docId = parts[1];
        const rIdx = parts[2] !== undefined && parts[2] !== '' ? Number(parts[2]) : null;

        const allDocs = state.giobbyDocs || [];
        const doc = allDocs.find(d => d.id === docId || d.giobby_id === docId);
        if (doc) {
          const validRows = (doc.rows || []).filter(r => !/^riferimento a od[va]/i.test(String(r.description || '').trim()) && Number(r.qty) > 0);
          const emRow = (rIdx !== null && validRows[rIdx]) ? validRows[rIdx] : (validRows[0] || {});

          const docNum = doc.doc_number || doc.giobby_id || '';
          const docDateStr = doc.doc_date ? formatDateIt(doc.doc_date) : '';
          const supplier = doc.contact_name || '';
          const emCode = String(emRow.code || emRow.item_code || '').trim();
          const emDesc = String(emRow.description || '').trim();
          const emUom = String(emRow.um || emRow.uom || 'MQ').trim().toUpperCase();
          const emQty = Number(emRow.qty) || 1;

          state.createDdtRows[idx].emDocInfo = {
            docId: doc.id,
            docNumber: docNum,
            docDate: docDateStr,
            supplier,
            code: emCode,
            description: emDesc,
            qty: emQty,
            uom: emUom,
            storageId: 'MB',
            storageName: 'MAGAZZINO BASE PR',
            storageBadge: '🏢 MAG. BASE'
          };
          state.createDdtRows[idx].code = emCode;
          state.createDdtRows[idx].description = emDesc || state.createDdtRows[idx].description;
          state.createDdtRows[idx].uom = emUom;
          state.createDdtRows[idx].availableInGiac = emQty;
          state.createDdtRows[idx].qty = emQty; // La quantità del DDT corrisponde alla quantità dell'EM associata
          state.createDdtRows[idx].storageId = 'MB';
          state.createDdtRows[idx].storageName = 'MAGAZZINO BASE PR';
          state.createDdtRows[idx].storageBadge = '🏢 MAG. BASE';
          state.createDdtRows[idx].selectedGiacKey = chosenKey;
          state.createDdtRows[idx].status = 'available';
          renderCreateDdtRows();
          updateCreateDdtTotals();
          return;
        }
      }

      const g26Catalog = getGiacenza26Catalog();
      const cciwCatalog = getItalwoodCatalog();
      const found = g26Catalog.find(item => item.key === chosenKey) || cciwCatalog.find(item => item.key === chosenKey);
      if (found) {
        state.createDdtRows[idx].emDocInfo = null; // Rimuove l'EM se l'utente sceglie un articolo da magazzino
        state.createDdtRows[idx].code = found.code;
        state.createDdtRows[idx].description = found.description;
        state.createDdtRows[idx].uom = found.uom || state.createDdtRows[idx].uom;
        state.createDdtRows[idx].availableInGiac = found.stock;
        state.createDdtRows[idx].selectedGiacKey = found.key;
        state.createDdtRows[idx].storageId = found.storageId;
        state.createDdtRows[idx].storageName = found.storageName;
        state.createDdtRows[idx].storageBadge = found.storageBadge;
        state.createDdtRows[idx].categoryInfo = found.category || classifyWarehouseMaterialCategory(found.description, found.code);
        if (found.stock > 0) {
          state.createDdtRows[idx].status = (state.createDdtRows[idx].reqQty && found.stock < state.createDdtRows[idx].reqQty) ? 'partial' : 'available';
        } else if (found.stock < 0) {
          state.createDdtRows[idx].status = 'negative';
        } else {
          state.createDdtRows[idx].status = 'zero';
        }
        renderCreateDdtRows();
        updateCreateDdtTotals();
      }
    });
  });

  tbody.querySelectorAll('.ddt-row-code').forEach(inp => {
    inp.addEventListener('input', e => {
      const idx = Number(e.target.dataset.rowIdx);
      state.createDdtRows[idx].code = e.target.value;
    });
  });

  tbody.querySelectorAll('.ddt-row-desc').forEach(inp => {
    inp.addEventListener('input', e => {
      const idx = Number(e.target.dataset.rowIdx);
      state.createDdtRows[idx].description = e.target.value;
      // Aggiornamento live del menu a tendina delle proposte senza perdere focus
      const tr = inp.closest('tr');
      const sel = tr ? tr.querySelector('.ddt-row-proposal-select') : null;
      if (sel) {
        const g26Catalog = getGiacenza26Catalog();
        const cciwCatalog = getItalwoodCatalog();
        state.createDdtRows[idx].g26Proposals = findRelevantGiacenzaProducts(e.target.value, g26Catalog, 10);
        state.createDdtRows[idx].cciwProposals = findRelevantGiacenzaProducts(e.target.value, cciwCatalog, 10);
        const catInfo = classifyWarehouseMaterialCategory(e.target.value, state.createDdtRows[idx].code);
        state.createDdtRows[idx].categoryInfo = catInfo;
        sel.innerHTML = renderWarehouseProposalOptions(state.createDdtRows[idx], state.createDdtWarehouseFilter || 'ALL');
      }
    });
    inp.addEventListener('change', e => {
      const idx = Number(e.target.dataset.rowIdx);
      const g26Catalog = getGiacenza26Catalog();
      const cciwCatalog = getItalwoodCatalog();
      state.createDdtRows[idx].g26Proposals = findRelevantGiacenzaProducts(e.target.value, g26Catalog, 10);
      state.createDdtRows[idx].cciwProposals = findRelevantGiacenzaProducts(e.target.value, cciwCatalog, 10);
      state.createDdtRows[idx].categoryInfo = classifyWarehouseMaterialCategory(e.target.value, state.createDdtRows[idx].code);
      renderCreateDdtRows();
    });
  });

  tbody.querySelectorAll('.ddt-row-qty').forEach(inp => {
    inp.addEventListener('input', e => {
      const idx = Number(e.target.dataset.rowIdx);
      const val = parseFloat(e.target.value);
      state.createDdtRows[idx].qty = isNaN(val) ? 0 : val;
      updateCreateDdtTotals();
    });
  });

  tbody.querySelectorAll('.ddt-row-uom').forEach(inp => {
    inp.addEventListener('input', e => {
      const idx = Number(e.target.dataset.rowIdx);
      state.createDdtRows[idx].uom = e.target.value.toUpperCase();
      updateCreateDdtTotals();
    });
  });

  tbody.querySelectorAll('[data-del-row-idx]').forEach(btn => {
    btn.addEventListener('click', e => {
      const idx = Number(e.currentTarget.dataset.delRowIdx);
      state.createDdtRows.splice(idx, 1);
      renderCreateDdtRows();
      updateCreateDdtTotals();
    });
  });
}

function addCreateDdtRow(initialData = {}) {
  const g26Catalog = getGiacenza26Catalog();
  const cciwCatalog = getItalwoodCatalog();
  const catInfo = classifyWarehouseMaterialCategory(initialData.description || '', initialData.code || '');
  const g26Proposals = findRelevantGiacenzaProducts(initialData.description || '', g26Catalog, 10);
  const cciwProposals = findRelevantGiacenzaProducts(initialData.description || '', cciwCatalog, 10);

  const defaultStorageId = state.createDdtWarehouseFilter === 'CCIW' ? 'CCIW' : 'G26';

  state.createDdtRows.push({
    id: 'ROW_' + Math.random().toString(36).substring(2, 9),
    code: initialData.code || '',
    description: initialData.description || '',
    categoryInfo: catInfo,
    storageId: initialData.storageId || defaultStorageId,
    storageName: (initialData.storageId || defaultStorageId) === 'CCIW' ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26',
    storageBadge: (initialData.storageId || defaultStorageId) === 'CCIW' ? '🌲 CV ITALWOOD' : '🏢 GIAC 26',
    uom: initialData.uom || 'MQ',
    reqQty: initialData.reqQty || null,
    availableInGiac: initialData.availableInGiac !== undefined ? initialData.availableInGiac : 0,
    status: initialData.status || 'manual',
    qty: initialData.qty !== undefined ? initialData.qty : 1,
    include: true,
    manual: true,
    selectedGiacKey: '',
    g26Proposals,
    cciwProposals
  });
  renderCreateDdtRows();
  updateCreateDdtTotals();
}

function updateCreateDdtTotals() {
  const badge = document.getElementById('createDdtRowsCountBadge');
  const sumEl = document.getElementById('createDdtTotalsSummary');
  const activeRows = state.createDdtRows.filter(r => r.include);
  if (badge) badge.textContent = `${activeRows.length} su ${state.createDdtRows.length} righe`;

  if (sumEl) {
    const totalsByUom = new Map();
    for (const r of activeRows) {
      const u = String(r.uom || 'MQ').toUpperCase();
      const q = Number(r.qty) || 0;
      totalsByUom.set(u, (totalsByUom.get(u) || 0) + q);
    }
    const parts = [];
    totalsByUom.forEach((val, uom) => {
      parts.push(`${Math.round(val * 100) / 100} ${uom}`);
    });
    sumEl.textContent = parts.length > 0 ? `· Totali da scaricare: ${parts.join(' · ')}` : '';
  }
}

function closeCreateDdtModal() {
  const modal = document.getElementById('createDdtModalOverlay');
  if (modal) modal.classList.add('hidden');
  state.createDdtCommessaId = null;
  state.createDdtRows = [];
}

async function submitCreateDdt(sendToGiobby = true) {
  const errBox = document.getElementById('createDdtErrorBox');
  const submitBtn = document.getElementById('createDdtModalSubmitBtn');
  const localBtn = document.getElementById('createDdtModalLocalBtn');

  const showError = msg => {
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
    }
  };

  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }

  const commessaId = state.createDdtCommessaId;
  if (!commessaId) {
    showError('Nessuna commessa selezionata.');
    return;
  }

  // Sincronizza i dati direttamente dai campi DOM della tabella prima di validazione e invio
  const tbody = document.getElementById('createDdtRowsTbody');
  if (tbody) {
    const trs = tbody.querySelectorAll('tr[data-row-id]');
    trs.forEach((tr, trIdx) => {
      const incCb = tr.querySelector('.ddt-row-include');
      const codeInp = tr.querySelector('.ddt-row-code');
      const descInp = tr.querySelector('.ddt-row-desc');
      const qtyInp = tr.querySelector('.ddt-row-qty');
      const uomInp = tr.querySelector('.ddt-row-uom');

      const r = state.createDdtRows[trIdx];
      if (r) {
        if (incCb) r.include = incCb.checked;
        if (codeInp) r.code = codeInp.value.trim();
        if (descInp) r.description = descInp.value.trim();
        if (qtyInp) {
          const val = parseFloat(qtyInp.value);
          r.qty = isNaN(val) ? 0 : val;
        }
        if (uomInp) r.uom = uomInp.value.trim().toUpperCase();
      }
    });
  }

  const activeRows = state.createDdtRows.filter(r => r.include);
  if (activeRows.length === 0) {
    showError('Seleziona almeno un articolo da inserire nel DDT.');
    return;
  }

  for (let i = 0; i < activeRows.length; i++) {
    const r = activeRows[i];
    if (!r.description || !r.description.trim()) {
      showError(`La riga #${i + 1} non ha una descrizione valida.`);
      return;
    }
    if (r.qty === null || r.qty === undefined || Number(r.qty) <= 0) {
      showError(`La riga #${i + 1} ("${r.description.slice(0, 30)}") ha una quantità non valida (deve essere maggiore di 0).`);
      return;
    }
  }

  const ref = document.getElementById('createDdtReference')?.value?.trim();
  const docDate = document.getElementById('createDdtDocDate')?.value;
  const destAddress = document.getElementById('createDdtDestAddress')?.value?.trim();
  const transportReason = document.getElementById('createDdtTransportReason')?.value;
  const carrier = document.getElementById('createDdtCarrier')?.value?.trim();
  const customer = document.getElementById('createDdtCustomer')?.value?.trim();
  const selectedWh = document.getElementById('createDdtWarehouse')?.value || 'ALL';
  const whName = selectedWh === 'CCIW' ? 'CV ITALWOOD NUOVO' : (selectedWh === 'G26' ? 'GIAC 26' : 'GIAC 26 / CV ITALWOOD');

  const payload = {
    commessaId,
    reference: ref,
    docDate,
    contactName: customer,
    destAddress,
    transportReason,
    carrier,
    warehouseId: selectedWh,
    warehouseName: whName,
    sendToGiobby: Boolean(sendToGiobby),
    rows: activeRows.map(r => ({
      materialId: r.materialId,
      code: r.code,
      description: String(r.description || '').replace(/\s*\[EM\s+[^\]]+\]/gi, '').trim(),
      qty: Number(r.qty),
      uom: r.uom,
      manual: r.manual,
      storageId: r.storageId || (r.emDocInfo ? 'MB' : (selectedWh !== 'ALL' ? selectedWh : 'G26')),
      storageName: r.storageName || (r.storageId === 'MB' ? 'MAGAZZINO BASE PR' : (r.storageId === 'CCIW' ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26')),
      em_doc_number: r.emDocInfo?.docNumber || null,
      em_doc_date: r.emDocInfo?.docDate || null,
      em_supplier: r.emDocInfo?.supplier || null,
      in_giac26: (r.storageId === 'G26' && (r.status === 'available' || r.status === 'partial')),
      in_italwood: (r.storageId === 'CCIW' && (r.status === 'available' || r.status === 'partial'))
    }))
  };

  const shouldOpenGiobby = document.getElementById('createDdtOpenGiobbyCb')?.checked ?? true;
  let preOpenedWindow = null;
  if (shouldOpenGiobby) {
    try {
      preOpenedWindow = window.open('about:blank', '_blank');
    } catch (_) {}
  }

  try {
    if (submitBtn) submitBtn.disabled = true;
    if (localBtn) localBtn.disabled = true;
    showToast(sendToGiobby ? `Invio DDT in corso verso Giobby (Scarico ${whName})...` : 'Registrazione DDT locale...');

    const res = await apiFetch('/api/giobby/create-ddt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok || !data.ok) {
      if (preOpenedWindow && !preOpenedWindow.closed) {
        try { preOpenedWindow.close(); } catch (_) {}
      }
      throw new Error(data.error || 'Errore durante la creazione del DDT.');
    }

    closeCreateDdtModal();
    showToast(data.message || `DDT creato con successo (Scarico ${whName})!`, 'success');

    // Apertura automatica del DDT compilato su Giobby Web
    if (shouldOpenGiobby && data.ddt) {
      const targetUrl = getGiobbyDocUrl(data.ddt);
      if (navigator.clipboard && data.ddt.doc_number) {
        navigator.clipboard.writeText(String(data.ddt.doc_number)).catch(() => {});
      }
      if (preOpenedWindow && !preOpenedWindow.closed) {
        preOpenedWindow.location.href = targetUrl;
      } else {
        window.open(targetUrl, '_blank');
      }
      showToast(`Apertura DDT N° ${data.ddt.doc_number || ''} su Giobby Web... (N° copiato negli appunti)`);
    }

    await loadInitialData();
    if (state.activeCommessaId === commessaId && !document.getElementById('commessaModalOverlay').classList.contains('hidden')) {
      openCommessaModal(commessaId);
    }
    renderAll();
  } catch (err) {
    if (preOpenedWindow && !preOpenedWindow.closed) {
      try { preOpenedWindow.close(); } catch (_) {}
    }
    showError(err.message || 'Errore nella creazione del DDT.');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
    if (localBtn) localBtn.disabled = false;
  }
}

async function handleGiacenza26FileUpload(file) {
  if (!file) return;
  try {
    showToast(`Caricamento giacenze da ${file.name}...`);
    const text = await file.text();
    const rows = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (rows.length === 0) {
      showToast('File vuoto.', 'error');
      return;
    }

    const giac26Items = [];
    const italwoodItems = [];

    let sep = '\t';
    if (rows[0].includes('\t')) sep = '\t';
    else if (rows[0].includes(';')) sep = ';';
    else if (rows[0].includes(',')) sep = ',';

    let headerIdx = -1;
    for (let i = 0; i < Math.min(5, rows.length); i++) {
      const lower = rows[i].toLowerCase();
      if (lower.includes('descriz') || lower.includes('prodotto') || lower.includes('quantit') || lower.includes('magazzino')) {
        headerIdx = i;
        break;
      }
    }

    const startIdx = headerIdx !== -1 ? headerIdx + 1 : 0;
    for (let i = startIdx; i < rows.length; i++) {
      const cols = rows[i].split(sep).map(c => c.replace(/^["']|["']$/g, '').trim());
      if (cols.length < 2) continue;

      let storage = 'GIACENZA 26';
      let location = 'GIAC26';
      let desc = '';
      let uom = 'KG';
      let qty = 0;
      let category = '';
      let code = '';

      // Standard Giobby StorageStock (Giacenza Magazzino):
      // Magazzino | Locazione | Descrizione Prodotto | Caratteristica | Um | Quantità | Categoria
      const firstCol = (cols[0] || '').toUpperCase();
      const isItalwood = firstCol.includes('ITALWOOD') || firstCol.includes('CCIW');
      const isGiac26 = firstCol.includes('GIAC') || firstCol.includes('26');

      if (cols.length >= 6 && (isItalwood || isGiac26)) {
        storage = isItalwood ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26';
        location = isItalwood ? 'CCIW' : (cols[1] || 'GIAC26');
        desc = cols[2];
        uom = cols[4] || 'KG';
        qty = parseFloat(cols[5].replace(/\./g, '').replace(',', '.')) || 0;
        category = cols[6] || '';
      } else {
        for (const col of cols) {
          const num = parseFloat(col.replace(/\./g, '').replace(',', '.'));
          if (!isNaN(num) && /^-?\d+([.,]\d+)?$/.test(col.trim())) {
            qty = num;
          } else if (col.length > 3 && !desc) {
            desc = col;
          } else if (/^(kg|mq|ml|nr|pz|lt)$/i.test(col)) {
            uom = col.toUpperCase();
          }
        }
      }

      if (desc) {
        const codeMatch = desc.match(/^\[([^\]]+)\]\s*(.*)$/);
        if (codeMatch) {
          code = codeMatch[1].trim();
          desc = codeMatch[2].trim();
        }

        const itemObj = {
          code,
          description: desc,
          uom: uom.toUpperCase(),
          stock: qty,
          category,
          storage: isItalwood ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26',
          location: isItalwood ? 'CCIW' : 'GIAC26'
        };

        if (isItalwood) {
          italwoodItems.push(itemObj);
        } else {
          giac26Items.push(itemObj);
        }
      }
    }

    if (giac26Items.length === 0 && italwoodItems.length === 0) {
      showToast('Nessun articolo valido riconosciuto nel file.', 'error');
      return;
    }

    const payload = {};
    if (giac26Items.length > 0) payload.giacenza26Stock = giac26Items;
    if (italwoodItems.length > 0) payload.italwoodStock = italwoodItems;

    const res = await apiFetch('/api/warehouse/giacenza26', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const resData = await res.json();
    if (!res.ok || !resData.ok) {
      throw new Error(resData.error || 'Errore salvataggio giacenze magazzino.');
    }

    if (resData.giacenza26Stock) state.giacenza26Stock = resData.giacenza26Stock;
    if (resData.italwoodStock) state.italwoodStock = resData.italwoodStock;

    showToast(`✅ Giacenze aggiornate: ${giac26Items.length} art. GIAC 26, ${italwoodItems.length} art. CV ITALWOOD.`, 'success');

    // Aggiorna righe aperte con entrambe le liste separate
    const g26Cat = getGiacenza26Catalog();
    const cciwCat = getItalwoodCatalog();
    state.createDdtRows.forEach(r => {
      r.g26Proposals = findRelevantGiacenzaProducts(r.description || '', g26Cat, 10);
      r.cciwProposals = findRelevantGiacenzaProducts(r.description || '', cciwCat, 10);
    });
    renderCreateDdtRows();
    updateCreateDdtTotals();
  } catch (err) {
    console.error('Errore caricamento giacenze:', err);
    showToast('Errore nel caricamento del file giacenza: ' + (err.message || err), 'error');
  }
}

function initCreateDdtQuickEm() {
  const linkEmBtn = document.getElementById('createDdtLinkEmBtn');
  const quickBox = document.getElementById('createDdtQuickEmBox');
  const closeBoxBtn = document.getElementById('createDdtCloseEmBoxBtn');
  const searchInp = document.getElementById('createDdtEmSearchInput');
  const resultsEl = document.getElementById('createDdtEmSearchResults');

  if (!linkEmBtn || !quickBox || !searchInp || !resultsEl) return;

  const renderSearchResults = (query = '') => {
    const q = query.trim().toUpperCase();
    const c = state.commesse.find(item => item.id === state.createDdtCommessaId);
    const existingDocIds = new Set((c?.docs || []).map(d => d.doc_id || d.id));

    const emDocs = (state.giobbyDocs || []).filter(d => {
      const type = String(d.doc_type || d.type || '').toUpperCase();
      return type === 'EM' || type === 'GOODS_RECEIPT';
    });

    let matches = [];
    if (!q) {
      const qCode = String(c?.quote_code || '').toUpperCase().trim();
      const cName = String(c?.client_name || '').toUpperCase().trim();
      matches = emDocs.filter(d => {
        const ref = String(d.reference || '').toUpperCase();
        const contact = String(d.contact_name || '').toUpperCase();
        return (qCode && ref.includes(qCode)) || (cName && (ref.includes(cName) || contact.includes(cName)));
      });
      if (matches.length < 5) {
        for (const d of emDocs) {
          if (!matches.includes(d)) matches.push(d);
          if (matches.length >= 10) break;
        }
      }
    } else {
      const terms = q.split(/\s+/).filter(Boolean);
      matches = emDocs.filter(d => {
        const haystack = [
          d.doc_number,
          d.reference,
          d.contact_name,
          d.notes,
          ...(d.rows || []).map(r => `${r.code || ''} ${r.description || ''}`)
        ].join(' ').toUpperCase();
        return terms.every(t => haystack.includes(t));
      });
    }

    if (matches.length === 0) {
      resultsEl.innerHTML = `<div style="padding:8px 10px; font-size:12px; color:#64748b; font-style:italic;">Nessuna Entrata Merci trovata per "${escapeHtml(query)}".</div>`;
      return;
    }

    resultsEl.innerHTML = matches.slice(0, 15).map(doc => {
      const isLinked = existingDocIds.has(doc.id) || existingDocIds.has(String(doc.giobby_id));
      const rowSnippet = (doc.rows || []).slice(0, 3).map(r => `${escapeHtml(r.description || '')} (${r.qty ?? r.quantity ?? ''} ${escapeHtml(r.um || r.unit || '')})`).join(' • ');
      return `
        <div style="background:#fff; border:1px solid ${isLinked ? '#86efac' : '#cbd5e1'}; border-radius:5px; padding:6px 10px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div style="font-size:12px; line-height:1.35; flex:1; min-width:0;">
            <div>
              <span style="font-weight:700; color:#1e40af;">EM N° ${escapeHtml(doc.doc_number || doc.id)}</span>
              <span style="color:#64748b;"> del ${escapeHtml(doc.doc_date || '')}</span> —
              <strong>${escapeHtml(doc.contact_name || 'Fornitore')}</strong>
              ${doc.reference ? `<span style="color:#475569; font-style:italic;"> (Rif: ${escapeHtml(doc.reference)})</span>` : ''}
              ${isLinked ? `<span class="badge" style="background:#dcfce7; color:#15803d; font-size:10px; margin-left:6px;">Già collegata</span>` : ''}
            </div>
            ${rowSnippet ? `<div style="font-size:11px; color:#64748b; margin-top:2px; text-overflow:ellipsis; overflow:hidden; white-space:nowrap;" title="${escapeHtml(rowSnippet)}">${rowSnippet}</div>` : ''}
          </div>
          <div>
            ${isLinked
              ? `<button type="button" class="btn btn-ghost btn-xs" disabled style="opacity:0.6; font-size:11px;">✓ Collegata</button>`
              : `<button type="button" class="btn btn-primary btn-xs quick-link-em-action-btn" data-em-id="${doc.id}" style="font-weight:600; font-size:11px; white-space:nowrap;">➕ Associa</button>`
            }
          </div>
        </div>
      `;
    }).join('');

    resultsEl.querySelectorAll('.quick-link-em-action-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const docId = btn.getAttribute('data-em-id');
        linkEmToCurrentCommessa(docId);
      });
    });
  };

  linkEmBtn.addEventListener('click', () => {
    const isHidden = quickBox.classList.toggle('hidden');
    if (!isHidden) {
      searchInp.value = '';
      renderSearchResults('');
      searchInp.focus();
    }
  });

  closeBoxBtn?.addEventListener('click', () => {
    quickBox.classList.add('hidden');
  });

  searchInp.addEventListener('input', e => {
    renderSearchResults(e.target.value);
  });
}

function linkEmToCurrentCommessa(docId) {
  const c = state.commesse.find(item => item.id === state.createDdtCommessaId);
  if (!c) {
    showToast('Commessa non trovata.', 'error');
    return;
  }
  const emDoc = (state.giobbyDocs || []).find(d => d.id === docId || String(d.giobby_id) === String(docId));
  if (!emDoc) {
    showToast('Documento EM non trovato in archivio.', 'error');
    return;
  }

  if (!Array.isArray(c.docs)) c.docs = [];
  const already = c.docs.some(l => l.doc_id === docId || l.doc_id === emDoc.id || String(l.doc_id) === String(emDoc.giobby_id));
  if (!already) {
    c.docs.push({ doc_id: emDoc.id, link_source: 'manual' });
  }

  // Sincronizza materiali con i documenti EM
  syncCommessaMaterialsWithEm(c);

  // Salva stato commessa
  if (state.dataMode === 'genesy_live') {
    apiFetch('/api/commesse/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) }).catch(console.error);
  } else {
    saveDemoState();
  }

  // Chiudi box ricerca e aggiorna la tabella righe del DDT
  const quickBox = document.getElementById('createDdtQuickEmBox');
  if (quickBox) quickBox.classList.add('hidden');

  renderCreateDdtRows();
  showToast(`EM N° ${emDoc.doc_number || emDoc.id} collegata alla commessa con successo!`, 'success');
}

// ---------------- Render All & Init ----------------
function resetToDefaultActiveView() {
  state.hubView = 'dashboard';
  state.activeTab = 'active';
  state.kpiFilter = null;
  state.purchaseTypeFilter = 'ALL';
  state.selectedSupplier = 'ALL';
  state.searchQuery = '';
  state.onlyWithAlerts = false;
  state.onlyWithFtv = false;
  state.deadlineSort = null;
  state.clientSort = null;
  const purSel = document.getElementById('purchaseTypeFilter');
  if (purSel) purSel.value = 'ALL';
  const supSel = document.getElementById('supplierFilter');
  if (supSel) {
    supSel.value = 'ALL';
    supSel.style.borderColor = '';
    supSel.style.background = '';
    supSel.style.fontWeight = '';
  }
  const globInp = document.getElementById('globalSearchInput');
  if (globInp) globInp.value = '';
  const searchInp = document.getElementById('searchInput');
  if (searchInp) searchInp.value = '';
  const clearGlobBtn = document.getElementById('clearGlobalSearchBtn');
  if (clearGlobBtn) clearGlobBtn.classList.add('hidden');
}

  const SURNAME_PARTICLES = new Set(['DI', 'DE', 'DEL', 'DELLA', 'DELLO', 'DEGLI', 'DELLE', 'DA', 'DAL', "DALL'", 'LA', 'LO', 'LI', 'SAN', "D'", 'VAN', 'VON']);
const COMPANY_CLIENT_RE = /\b(S\.?R\.?L\.?S?|S\.?N\.?C\.?|S\.?A\.?S\.?|S\.?P\.?A\.?|COOP|SOC\.?|STUDIO|IMPRESA|EDILE|ARCH\.?|GEOM\.?|ING\.?|SRL|SNC|SAS|SPA)\b|&/i;

function getClientSurnameSortKey(name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  if (COMPANY_CLIENT_RE.test(clean)) return clean.toUpperCase();
  const parts = clean.split(' ');
  if (parts.length <= 1) return clean.toUpperCase();
  let surnameIdx = parts.length - 1;
  while (surnameIdx > 1 && SURNAME_PARTICLES.has(parts[surnameIdx - 1].toUpperCase())) {
    surnameIdx--;
  }
  const surname = parts.slice(surnameIdx).join(' ');
  const given = parts.slice(0, surnameIdx).join(' ');
  return `${surname} ${given}`.toUpperCase();
}

function compareClientsBySurname(aName, bName) {
  const ka = getClientSurnameSortKey(aName);
  const kb = getClientSurnameSortKey(bName);
  const cmp = ka.localeCompare(kb, 'it', { sensitivity: 'base' });
  if (cmp !== 0) return cmp;
  return String(aName || '').localeCompare(String(bName || ''), 'it', { sensitivity: 'base' });
}

function renderAll() {
  syncSupplierSelectOptions();
  renderHubAndViews();
  renderKPIs();
  document.querySelectorAll('.tab-btn').forEach(btn => {
    if (btn.dataset.tab) {
      btn.classList.toggle('active', state.hubView === 'dashboard' && btn.dataset.tab === state.activeTab);
    } else if (btn.classList.contains('tab-btn-magazzino')) {
      btn.classList.toggle('active', state.hubView === 'in_magazzino_em');
    }
  });
  if (state.hubView === 'dashboard') renderDashboardTable();
  else if (state.hubView === 'in_magazzino_em') renderMagazzinoView();
  else if (state.hubView === 'ddt_view') renderDdtView();
  else if (state.hubView === 'assoc_queue') renderAssocQueue();
  renderMemos();
}

async function init() {
  const isEmbedded = new URLSearchParams(window.location.search).get('embedded') === '1';
  if (isEmbedded) {
    document.body.classList.add('nc-embedded');
  }
  try {
    const savedCollapsed = localStorage.getItem(HUB_COLLAPSED_KEY);
    if (savedCollapsed !== null) {
      state.hubCollapsed = savedCollapsed === '1';
    } else {
      state.hubCollapsed = isEmbedded;
    }
  } catch (_) {}

  document.getElementById('pinLoginForm')?.addEventListener('submit', submitPinLogin);
  document.getElementById('logoutPinBtn')?.addEventListener('click', () => {
    clearStoredPin();
    state.authPin = '';
    state.commesse = [];
    state.giobbyDocs = [];
    state.memos = [];
    state.warehouseValuations = {};
    state.pendingDownloadInvoices = [];
    state.autoPromptedDownloadKeys.clear();
    state.selectedPrintIds.clear();
    applyAuthIdentity({ role: 'ADMIN', user: 'ADMIN', label: '' });
    renderAll();
    const bannerTxt = document.getElementById('modeBannerText');
    if (bannerTxt) bannerTxt.textContent = 'Sessione bloccata — inserisci il PIN per accedere.';
    openPinModal();
  });

  const toolbarTabs = document.querySelector('#viewDashboard .toolbar .tabs');
  if (isEmbedded && toolbarTabs && !document.getElementById('ncToggleKpiFiltersBtn')) {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = 'ncToggleKpiFiltersBtn';
    toggleBtn.className = 'btn btn-ghost btn-xs';
    toggleBtn.style.marginLeft = 'auto';
    const syncLbl = () => {
      const hidden = document.body.classList.contains('nc-hide-kpis');
      toggleBtn.textContent = hidden ? '🎛️ Mostra KPI & Filtri' : '🗜️ Solo Tabella';
    };
    toggleBtn.addEventListener('click', () => {
      document.body.classList.toggle('nc-hide-kpis');
      document.body.classList.toggle('nc-hide-filters');
      syncLbl();
    });
    syncLbl();
    toolbarTabs.appendChild(toggleBtn);
  }

  document.getElementById('hubToggleBtn').addEventListener('click', () => {
    state.hubCollapsed = !state.hubCollapsed;
    try { localStorage.setItem(HUB_COLLAPSED_KEY, state.hubCollapsed ? '1' : '0'); } catch (_) {}
    renderHubAndViews();
  });

  document.querySelectorAll('.hub-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.hubView;
      if (view === 'ripristini') {
        state.hubView = 'dashboard';
        state.purchaseTypeFilter = 'ripristini';
        state.kpiFilter = null;
        const sel = document.getElementById('purchaseTypeFilter');
        if (sel) sel.value = 'ripristini';
      } else if (view === 'ripristini_closed') {
        state.hubView = 'dashboard';
        state.purchaseTypeFilter = 'ripristini_closed';
        state.kpiFilter = null;
        const sel = document.getElementById('purchaseTypeFilter');
        if (sel) sel.value = 'ripristini_closed';
      } else if (view === 'decking') {
        state.hubView = 'dashboard';
        state.purchaseTypeFilter = 'decking';
        state.kpiFilter = null;
        const sel = document.getElementById('purchaseTypeFilter');
        if (sel) sel.value = 'decking';
      } else if (view === 'wpc') {
        state.hubView = 'dashboard';
        state.purchaseTypeFilter = 'wpc';
        state.kpiFilter = null;
        const sel = document.getElementById('purchaseTypeFilter');
        if (sel) sel.value = 'wpc';
      } else if (view === 'in_magazzino_em') {
        state.hubView = 'in_magazzino_em';
        state.kpiFilter = null;
        checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
      } else {
        state.hubView = view;
        if (view === 'dashboard') {
          state.activeTab = 'active';
          state.kpiFilter = null;
          state.purchaseTypeFilter = 'ALL';
          const sel = document.getElementById('purchaseTypeFilter');
          if (sel) sel.value = 'ALL';
        } else if (
          view === 'dashboard' &&
          (state.purchaseTypeFilter === 'ripristini' ||
            state.purchaseTypeFilter === 'ripristini_closed' ||
            state.purchaseTypeFilter === 'decking' ||
            state.purchaseTypeFilter === 'wpc' ||
            state.purchaseTypeFilter === 'in_magazzino_em')
        ) {
          state.purchaseTypeFilter = 'ALL';
          const sel = document.getElementById('purchaseTypeFilter');
          if (sel) sel.value = 'ALL';
        }
      }
      renderAll();
    });
  });

  document.getElementById('sedeSelect').addEventListener('change', e => {
    state.selectedSede = e.target.value;
    state.kpiFilter = null;
    renderAll();
  });

  document.querySelectorAll('.tab-btn').forEach(btn => {
    if (!btn.dataset.tab) return;
    btn.addEventListener('click', () => {
      state.hubView = 'dashboard';
      state.activeTab = btn.dataset.tab;
      state.kpiFilter = null;
      renderAll();
    });
  });

  document.querySelectorAll('[data-mag-goto-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.hubView = 'dashboard';
      state.activeTab = btn.dataset.magGotoTab;
      state.kpiFilter = null;
      if (state.purchaseTypeFilter === 'in_magazzino_em') {
        state.purchaseTypeFilter = 'ALL';
        const sel = document.getElementById('purchaseTypeFilter');
        if (sel) sel.value = 'ALL';
      }
      renderAll();
    });
  });

  document.getElementById('openMagazzinoTabBtn')?.addEventListener('click', () => {
    state.hubView = 'in_magazzino_em';
    renderAll();
    checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
  });

  document.getElementById('magBackToCommesseBtn')?.addEventListener('click', () => {
    resetToDefaultActiveView();
    renderAll();
  });

  document.getElementById('magFromDateInput')?.addEventListener('change', e => {
    state.magazzinoFilters.fromDate = e.target.value || '';
    renderMagazzinoView();
  });

  document.getElementById('magAsOfDateInput')?.addEventListener('change', e => {
    state.magazzinoFilters.asOfDate = e.target.value || getMagazzinoDefaultDate();
    renderMagazzinoView();
  });

  document.getElementById('magTodayBtn')?.addEventListener('click', () => {
    state.magazzinoFilters.fromDate = '';
    state.magazzinoFilters.asOfDate = getMagazzinoDefaultDate();
    renderMagazzinoView();
  });

  document.getElementById('magCurrentMonthBtn')?.addEventListener('click', () => {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    state.magazzinoFilters.fromDate = `${y}-${m}-01`;
    state.magazzinoFilters.asOfDate = getMagazzinoDefaultDate();
    renderMagazzinoView();
  });

  document.getElementById('magLastMonthBtn')?.addEventListener('click', () => {
    const today = new Date();
    const firstDayLastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const lastDayLastMonth = new Date(today.getFullYear(), today.getMonth(), 0);
    const y1 = firstDayLastMonth.getFullYear();
    const m1 = String(firstDayLastMonth.getMonth() + 1).padStart(2, '0');
    const y2 = lastDayLastMonth.getFullYear();
    const m2 = String(lastDayLastMonth.getMonth() + 1).padStart(2, '0');
    const d2 = String(lastDayLastMonth.getDate()).padStart(2, '0');
    state.magazzinoFilters.fromDate = `${y1}-${m1}-01`;
    state.magazzinoFilters.asOfDate = `${y2}-${m2}-${d2}`;
    renderMagazzinoView();
  });

  document.getElementById('magSupplierFilter')?.addEventListener('change', e => {
    state.magazzinoFilters.supplier = e.target.value;
    renderMagazzinoView();
  });

  document.getElementById('magProductFilter')?.addEventListener('change', e => {
    state.magazzinoFilters.product = e.target.value;
    renderMagazzinoView();
  });

  document.getElementById('magClientFilter')?.addEventListener('change', e => {
    state.magazzinoFilters.client = e.target.value;
    renderMagazzinoView();
  });

  document.getElementById('magValuationFilter')?.addEventListener('change', e => {
    state.magazzinoFilters.valuation = e.target.value;
    renderMagazzinoView();
  });

  document.getElementById('magKpiValoreCard')?.addEventListener('click', () => {
    if (state.magazzinoFilters.valuation === 'ALL') {
      state.magazzinoFilters.valuation = 'VALUED';
    } else if (state.magazzinoFilters.valuation === 'VALUED') {
      state.magazzinoFilters.valuation = 'UNVALUED';
    } else {
      state.magazzinoFilters.valuation = 'ALL';
    }
    renderMagazzinoView();
  });

  function syncAndApplySearch(rawVal) {
    const val = rawVal || '';
    state.searchQuery = val;
    state.magazzinoFilters.search = val;

    const legacySearch = document.getElementById('searchInput');
    if (legacySearch && legacySearch.value !== val) legacySearch.value = val;
    const magSearch = document.getElementById('magSearchInput');
    if (magSearch && magSearch.value !== val) magSearch.value = val;
    const globInp = document.getElementById('globalSearchInput');
    if (globInp && globInp.value !== val) globInp.value = val;

    const clearBtn = document.getElementById('clearGlobalSearchBtn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !val.trim());

    if (state.hubView === 'dashboard') {
      renderDashboardTable();
    } else if (state.hubView === 'in_magazzino_em') {
      renderMagazzinoView();
    } else if (state.hubView === 'ddt_view') {
      renderDdtView();
    } else if (state.hubView === 'assoc_queue') {
      renderAssocQueue();
    }
  }

  const globalSearchInput = document.getElementById('globalSearchInput');
  const clearGlobalSearchBtn = document.getElementById('clearGlobalSearchBtn');
  if (globalSearchInput) {
    globalSearchInput.addEventListener('input', e => {
      syncAndApplySearch(e.target.value);
    });
    globalSearchInput.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        globalSearchInput.value = '';
        syncAndApplySearch('');
      }
    });
  }
  if (clearGlobalSearchBtn) {
    clearGlobalSearchBtn.addEventListener('click', () => {
      if (globalSearchInput) {
        globalSearchInput.value = '';
        globalSearchInput.focus();
      }
      syncAndApplySearch('');
    });
  }

  document.getElementById('magSearchInput')?.addEventListener('input', e => {
    syncAndApplySearch(e.target.value);
  });

  document.getElementById('magResetFiltersBtn')?.addEventListener('click', () => {
    state.magazzinoFilters.fromDate = '';
    state.magazzinoFilters.asOfDate = getMagazzinoDefaultDate();
    state.magazzinoFilters.supplier = 'ALL';
    state.magazzinoFilters.product = 'ALL';
    state.magazzinoFilters.client = 'ALL';
    state.magazzinoFilters.valuation = 'ALL';
    state.magazzinoFilters.showExcluded = false;
    syncAndApplySearch('');
  });

  document.getElementById('magToggleExcludedBtn')?.addEventListener('click', () => {
    state.magazzinoFilters.showExcluded = !state.magazzinoFilters.showExcluded;
    renderMagazzinoView();
  });

  document.querySelectorAll('[data-mag-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const col = th.dataset.magSort;
      if (state.magazzinoFilters.sortBy === col) {
        state.magazzinoFilters.sortDir = state.magazzinoFilters.sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        state.magazzinoFilters.sortBy = col;
        state.magazzinoFilters.sortDir = col === 'em_date' || col === 'qty' || col === 'total_price' ? 'desc' : 'asc';
      }
      renderMagazzinoView();
    });
  });

  const magPdfInput = document.getElementById('magPdfFileInput');
  document.getElementById('magUploadPdfBtn')?.addEventListener('click', () => {
    if (magPdfInput) {
      magPdfInput.value = '';
      magPdfInput.click();
    }
  });
  document.getElementById('magDropPickBtn')?.addEventListener('click', () => {
    if (magPdfInput) {
      magPdfInput.value = '';
      magPdfInput.click();
    }
  });
  magPdfInput?.addEventListener('change', e => {
    if (e.target.files?.length) handleMagPdfUpload(e.target.files);
  });
  document.getElementById('magCheckDownloadsBtn')?.addEventListener('click', () => {
    checkPendingDownloadInvoices({ manual: true, autoPrompt: true });
  });
  document.getElementById('magOpenPendingDownloadsBtn')?.addEventListener('click', () => {
    openPendingDownloadsModal();
  });
  document.getElementById('magIgnorePendingDownloadsBtn')?.addEventListener('click', () => {
    ignorePendingDownloads();
  });
  document.getElementById('invoicePdfIgnoreDownloadBtn')?.addEventListener('click', () => {
    const draft = state.invoicePdfDraft;
    if (draft && draft.results) ignorePendingDownloads(draft.results);
  });
  document.getElementById('invoicePdfCloseBtn')?.addEventListener('click', closeInvoicePdfModal);
  document.getElementById('invoicePdfCancelBtn')?.addEventListener('click', closeInvoicePdfModal);
  document.getElementById('invoicePdfConfirmBtn')?.addEventListener('click', saveInvoiceValuations);
  document.getElementById('invoicePdfRemoveBtn')?.addEventListener('click', deleteCurrentManualValuation);
  document.getElementById('invoicePdfModalOverlay')?.addEventListener('click', e => {
    if (e.target.id === 'invoicePdfModalOverlay') closeInvoicePdfModal();
  });

  // Valorizzazione Automatica Giacenza da Fatture Giobby
  document.getElementById('magAutoValueGiobbyBtn')?.addEventListener('click', handleAutoValueGiobbyClick);
  document.getElementById('autoValueGiobbyCloseBtn')?.addEventListener('click', closeAutoValueGiobbyModal);
  document.getElementById('autoValueGiobbyCancelBtn')?.addEventListener('click', closeAutoValueGiobbyModal);
  document.getElementById('autoValueGiobbyConfirmBtn')?.addEventListener('click', confirmAutoValueGiobby);
  document.getElementById('autoValueGiobbySelectAllBtn')?.addEventListener('click', () => {
    if (state.autoValueGiobbyDraft?.matches) {
      for (const m of state.autoValueGiobbyDraft.matches) {
        if (m.confidence_score >= 70) state.autoValueGiobbyDraft.selectedKeys.add(m.valuation_key);
      }
      renderAutoValueGiobbyModal();
    }
  });
  document.getElementById('autoValueGiobbyDeselectAllBtn')?.addEventListener('click', () => {
    if (state.autoValueGiobbyDraft) {
      state.autoValueGiobbyDraft.selectedKeys.clear();
      renderAutoValueGiobbyModal();
    }
  });
  document.getElementById('autoValueGiobbyModalOverlay')?.addEventListener('click', e => {
    if (e.target.id === 'autoValueGiobbyModalOverlay') closeAutoValueGiobbyModal();
  });

  initMagazzinoDragAndDrop();

  document.getElementById('magPrintBtn')?.addEventListener('click', () => openPrintPreview('magazzino_em'));
  document.getElementById('magExportExcelBtn')?.addEventListener('click', exportMagazzinoExcel);

  document.querySelectorAll('.kpi-card').forEach(btn => {
    btn.addEventListener('click', () => {
      const kpi = btn.dataset.kpi;
      state.activeTab = 'active';
      state.kpiFilter = state.kpiFilter === kpi || kpi === 'all_active' ? null : kpi;
      renderAll();
    });
  });

  document.getElementById('clearKpiFilterBtn').addEventListener('click', () => {
    state.kpiFilter = null;
    renderAll();
  });

  document.getElementById('searchInput')?.addEventListener('input', e => {
    syncAndApplySearch(e.target.value);
  });

  document.getElementById('purchaseTypeFilter').addEventListener('change', e => {
    state.purchaseTypeFilter = e.target.value;
    if (state.purchaseTypeFilter === 'in_magazzino_em') {
      state.activeTab = 'active';
      state.kpiFilter = null;
    }
    renderAll();
  });

  document.getElementById('clearSpecialSectionBtn')?.addEventListener('click', () => {
    state.purchaseTypeFilter = 'ALL';
    const sel = document.getElementById('purchaseTypeFilter');
    if (sel) sel.value = 'ALL';
    renderAll();
  });

  document.getElementById('alertsFilterBtn').addEventListener('click', () => {
    state.onlyWithAlerts = !state.onlyWithAlerts;
    renderDashboardTable();
  });

  document.getElementById('ftvFilterBtn')?.addEventListener('click', () => {
    state.onlyWithFtv = !state.onlyWithFtv;
    renderDashboardTable();
  });

  document.getElementById('agentFilter')?.addEventListener('change', e => {
    state.selectedAgent = e.target.value;
    state.currentUser = e.target.value === 'ALL' ? 'ADMIN' : e.target.value;
    const topSel = document.getElementById('agentViewSelect');
    if (topSel) topSel.value = state.currentUser;
    state.kpiFilter = null;
    renderAll();
  });

  document.getElementById('supplierFilter')?.addEventListener('change', e => {
    state.selectedSupplier = e.target.value;
    renderAll();
  });

  document.getElementById('clearSupplierFilterBtn')?.addEventListener('click', () => {
    state.selectedSupplier = 'ALL';
    syncSupplierSelectOptions();
    renderAll();
  });

  document.getElementById('agentViewSelect')?.addEventListener('change', e => {
    state.currentUser = e.target.value;
    state.selectedAgent = e.target.value === 'ADMIN' ? 'ALL' : e.target.value;
    const toolbarSel = document.getElementById('agentFilter');
    if (toolbarSel) toolbarSel.value = state.selectedAgent;
    state.kpiFilter = null;
    renderAll();
  });

  const refreshBtn = document.getElementById('refreshDataBtn') || document.getElementById('resetDemoBtn');
  refreshBtn?.addEventListener('click', async () => {
    showToast('Ricaricamento archivio operativo...');
    await loadInitialData();
    renderAll();
    showToast('Dati operativi ricaricati.');
  });
  document.getElementById('simulateSyncBtn').addEventListener('click', runGenesyImport);
  document.getElementById('syncGiobbyBtn').addEventListener('click', runGiobbySync);

  document.getElementById('toggleNotesDrawerBtn').addEventListener('click', () => document.getElementById('notesDrawer').classList.toggle('hidden'));
  document.getElementById('closeNotesDrawerBtn').addEventListener('click', () => document.getElementById('notesDrawer').classList.add('hidden'));
  document.getElementById('addMemoBtn').addEventListener('click', () => {
    const inp = document.getElementById('memoInput');
    const txt = inp.value.trim();
    if (!txt) return;
    state.memos.unshift({ id: 'MEM-' + Date.now(), sede_code: 'romagna', text: txt });
    inp.value = '';
    saveDemoState();
    renderMemos();
  });

  document.getElementById('modalCloseBtn').addEventListener('click', closeCommessaModal);
  document.getElementById('modalCancelBtn').addEventListener('click', closeCommessaModal);
  document.getElementById('modalSaveBtn').addEventListener('click', saveModalDraft);
  document.getElementById('modalToggleHistoryBtn')?.addEventListener('click', async () => {
    const d = state.modalDraft;
    if (!d) return;
    const newStatus = d.operational_status === 'history' ? 'active' : 'history';
    closeCommessaModal();
    await updateCommesseOperationalStatus([d.id], newStatus);
  });
  document.getElementById('modalToggleRipristinoClosedBtn')?.addEventListener('click', async () => {
    const d = state.modalDraft;
    if (!d) return;
    const newClosed = !d.ripristino_closed;
    closeCommessaModal();
    await updateCommesseRipristinoClosed([d.id], newClosed);
  });
  document.getElementById('modalToggleNoOfBtn')?.addEventListener('click', async () => {
    const d = state.modalDraft;
    if (!d) return;
    const nextVal = !d.no_of_needed;
    closeCommessaModal();
    await updateCommesseNoOfNeeded([d.id], nextVal);
  });
  document.getElementById('bulkMoveHistoryBtn')?.addEventListener('click', async () => {
    if (state.selectedPrintIds.size === 0) return;
    const ids = Array.from(state.selectedPrintIds);
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    await updateCommesseOperationalStatus(ids, 'history');
  });
  document.getElementById('bulkRestoreActiveBtn')?.addEventListener('click', async () => {
    if (state.selectedPrintIds.size === 0) return;
    const ids = Array.from(state.selectedPrintIds);
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    await updateCommesseOperationalStatus(ids, 'active');
  });
  document.getElementById('bulkSetNoOfBtn')?.addEventListener('click', async () => {
    if (state.selectedPrintIds.size === 0) return;
    const ids = Array.from(state.selectedPrintIds);
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    await updateCommesseNoOfNeeded(ids, true);
  });
  document.getElementById('bulkUnsetNoOfBtn')?.addEventListener('click', async () => {
    if (state.selectedPrintIds.size === 0) return;
    const ids = Array.from(state.selectedPrintIds);
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    await updateCommesseNoOfNeeded(ids, false);
  });
  document.getElementById('bulkMoveRipristiniClosedBtn')?.addEventListener('click', async () => {
    if (state.selectedPrintIds.size === 0) return;
    const ids = Array.from(state.selectedPrintIds);
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    await updateCommesseRipristinoClosed(ids, true);
  });
  document.getElementById('bulkRestoreRipristiniActiveBtn')?.addEventListener('click', async () => {
    if (state.selectedPrintIds.size === 0) return;
    const ids = Array.from(state.selectedPrintIds);
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    await updateCommesseRipristinoClosed(ids, false);
  });
  document.getElementById('bulkDeselectBtn')?.addEventListener('click', () => {
    state.selectedPrintIds.clear();
    updatePrintSelectionUI();
    renderDashboardTable();
  });
  document.getElementById('modalPrintSpuntaBtn').addEventListener('click', () => {
    if (state.modalDraft) openPrintPreview('spunta', state.modalDraft);
  });
  document.getElementById('modalPrintCompletaBtn').addEventListener('click', () => {
    if (state.modalDraft) openPrintPreview('completa', state.modalDraft);
  });

  // Menu Stampa / Esporta & Anteprima A4
  document.getElementById('printMenuBtn').addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('printDropdownMenu').classList.toggle('hidden');
  });
  document.addEventListener('click', e => {
    if (!document.getElementById('printDropdownWrap').contains(e.target)) {
      document.getElementById('printDropdownMenu').classList.add('hidden');
    }
  });
  document.querySelectorAll('[data-print-mode]').forEach(btn => {
    btn.addEventListener('click', () => openPrintPreview(btn.dataset.printMode));
  });
  document.getElementById('exportMagazzinoExcelBtn')?.addEventListener('click', exportMagazzinoExcel);
  document.getElementById('bannerExportMagazzinoExcelBtn')?.addEventListener('click', exportMagazzinoExcel);
  document.getElementById('bannerPrintMagazzinoBtn')?.addEventListener('click', () => openPrintPreview('magazzino_em'));
  document.getElementById('exportCsvBtn').addEventListener('click', exportFilteredCsv);
  document.getElementById('clearPrintSelBtn').addEventListener('click', () => {
    state.selectedPrintIds.clear();
    renderDashboardTable();
  });
  document.getElementById('thClientSort')?.addEventListener('click', () => {
    state.clientSort = state.clientSort === null ? 'asc' : state.clientSort === 'asc' ? 'desc' : null;
    if (state.clientSort) state.deadlineSort = null;
    renderDashboardTable();
  });
  document.getElementById('thDeadlineSort')?.addEventListener('click', () => {
    state.deadlineSort = state.deadlineSort === null ? 'asc' : state.deadlineSort === 'asc' ? 'desc' : null;
    if (state.deadlineSort) state.clientSort = null;
    renderDashboardTable();
  });
  document.getElementById('selectAllCommesseCb').addEventListener('change', e => {
    const visible = getFilteredDashboardRows();
    if (e.target.checked) visible.forEach(r => state.selectedPrintIds.add(r.id));
    else visible.forEach(r => state.selectedPrintIds.delete(r.id));
    renderDashboardTable();
  });
  document.getElementById('doBrowserPrintBtn').addEventListener('click', () => window.print());
  document.getElementById('closePrintPreviewBtn').addEventListener('click', () => {
    document.getElementById('printPreviewOverlay').classList.add('hidden');
  });
  document.getElementById('addCommessaRemBtn').addEventListener('click', () => {
    const d = state.modalDraft;
    if (!d) return;
    const txtEl = document.getElementById('newRemText');
    const dateEl = document.getElementById('newRemDate');
    const assEl = document.getElementById('newRemAssignee');
    const text = txtEl.value.trim();
    if (!text) return;
    if (!Array.isArray(d.reminders)) d.reminders = [];
    d.reminders.unshift({
      id: 'REM-' + Date.now(),
      text,
      due_date: dateEl.value || null,
      assignee: assEl.value.trim() || null,
      done: false
    });
    txtEl.value = '';
    dateEl.value = '';
    assEl.value = '';
    renderModalContent();
  });
  document.getElementById('modalOpenAssocBtn').addEventListener('click', () => {
    const box = document.getElementById('modalQuickAssocBox');
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) renderModalQuickDocSearch();
  });
  document.getElementById('modalDocSearchInput').addEventListener('input', renderModalQuickDocSearch);

  const getModalCommessaId = () => state.activeCommessaId || state.modalDraft?.id || null;

  document.getElementById('modalOpenCreateOfBtn')?.addEventListener('click', () => {
    const cId = getModalCommessaId();
    if (cId) openCreateOfModal(cId);
  });
  document.getElementById('createOfModalCloseBtn')?.addEventListener('click', closeCreateOfModal);
  document.getElementById('createOfModalCancelBtn')?.addEventListener('click', closeCreateOfModal);
  document.getElementById('createOfAddRowBtn')?.addEventListener('click', () => addCreateOfRow());
  document.getElementById('createOfVendorSelect')?.addEventListener('change', updateCreateOfVendorInfo);
  document.getElementById('createOfVendorFilter')?.addEventListener('input', e => {
    renderCreateOfVendorOptions(e.target.value);
  });
  document.getElementById('createOfModalSubmitBtn')?.addEventListener('click', submitCreateOfOrder);

  // Modale Creazione DDT da Giacenza 26
  document.getElementById('modalOpenCreateDdtBtn')?.addEventListener('click', () => {
    const cId = getModalCommessaId();
    if (cId) openCreateDdtModal(cId);
  });
  document.getElementById('modalFooterCreateDdtBtn')?.addEventListener('click', () => {
    const cId = getModalCommessaId();
    if (cId) openCreateDdtModal(cId);
  });
  document.getElementById('createDdtModalCloseBtn')?.addEventListener('click', closeCreateDdtModal);
  document.getElementById('createDdtModalCancelBtn')?.addEventListener('click', closeCreateDdtModal);
  document.getElementById('createDdtAddRowBtn')?.addEventListener('click', () => addCreateDdtRow());
  document.getElementById('createDdtSelectAllBtn')?.addEventListener('click', () => {
    state.createDdtRows.forEach(r => (r.include = true));
    renderCreateDdtRows();
    updateCreateDdtTotals();
  });
  document.getElementById('createDdtDeselectAllBtn')?.addEventListener('click', () => {
    state.createDdtRows.forEach(r => (r.include = false));
    renderCreateDdtRows();
    updateCreateDdtTotals();
  });
  document.getElementById('createDdtModalLocalBtn')?.addEventListener('click', () => submitCreateDdt(false));
  document.getElementById('createDdtModalSubmitBtn')?.addEventListener('click', () => submitCreateDdt(true));
  document.getElementById('createDdtWarehouse')?.addEventListener('change', e => {
    state.createDdtWarehouseFilter = e.target.value;
    renderCreateDdtRows();
  });

  const giacFileInput = document.getElementById('createDdtGiacFileInput');
  document.getElementById('createDdtSyncGiacBtn')?.addEventListener('click', () => {
    if (giacFileInput) {
      giacFileInput.value = '';
      giacFileInput.click();
    }
  });
  giacFileInput?.addEventListener('change', async e => {
    if (e.target.files?.length) {
      await handleGiacenza26FileUpload(e.target.files[0]);
    }
  });

  document.getElementById('giobbySearchInput').addEventListener('input', renderAssocWorkspace);
  document.getElementById('giobbyTypeFilter').addEventListener('change', renderAssocWorkspace);
  document.getElementById('confirmManualLinkBtn').addEventListener('click', confirmManualAssociations);

  initDocPreviewPopover();
  initWarehouseValuationPopover();
  initCreateDdtQuickEm();
  initPreGenesyModal();

  resetToDefaultActiveView();

  const isNcVisible = () => !document.hidden && (!window.frameElement || window.frameElement.offsetParent !== null);

  const savedPin = readStoredPin();
  setInterval(async () => {
    if (!state.authPin || state.modalDraft || !isNcVisible()) return;
    await loadInitialData();
    renderAll();
  }, 60000);

  // Auto-autenticazione tramite sessione Hub AI (evita doppio PIN)
  try {
    const sessRes = await fetch('/api/nc/auth/session', { credentials: 'same-origin' });
    if (sessRes.ok) {
      const sessAuth = await sessRes.json();
      if (sessAuth && sessAuth.ok) {
        state.authPin = 'HUB_SESSION';
        applyAuthIdentity(sessAuth);
        resetToDefaultActiveView();
        await loadInitialData();
        renderAll();
        const targetComm = new URLSearchParams(window.location.search).get('commessa');
        if (targetComm) {
          openCommessaByIdOrCode(targetComm);
        }
        if (state.hubView === 'in_magazzino_em' && !document.body.classList.contains('nc-hide-valuation')) {
          checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
        }
        setInterval(() => {
          if (isNcVisible() && state.hubView === 'in_magazzino_em' && state.authPin && !document.body.classList.contains('nc-hide-valuation')) {
            checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
          }
        }, 15000);
        return;
      }
    }
  } catch (_) {}

  if (savedPin) {
    const auth = await verifyPinOnServer(savedPin);
    if (auth.ok) {
      state.authPin = savedPin;
      applyAuthIdentity(auth);
      resetToDefaultActiveView();
      await loadInitialData();
      renderAll();
      if (state.hubView === 'in_magazzino_em') {
        checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
      }
      setInterval(() => {
        if (isNcVisible() && state.hubView === 'in_magazzino_em' && state.authPin && !document.body.classList.contains('nc-hide-valuation')) {
          checkPendingDownloadInvoices({ manual: false, autoPrompt: true });
        }
      }, 15000);
      return;
    }
    clearStoredPin();
  }
  renderAll();
  openPinModal();
}

function getUnlinkedGiobbyOcs() {
  const linkedDocIds = new Set();
  for (const c of state.commesse || []) {
    for (const l of c.docs || []) {
      if (l.link_status !== 'rejected') linkedDocIds.add(l.doc_id);
    }
  }
  return (state.giobbyDocs || [])
    .filter(d => d && d.doc_type === 'OC' && !linkedDocIds.has(d.id))
    .filter(d => state.selectedSede === 'ALL' || (d.sede_code || 'romagna') === state.selectedSede)
    .sort((a, b) => (b.doc_date || '').localeCompare(a.doc_date || ''));
}

function renderPreGenesyOcList() {
  const listEl = document.getElementById('preGenesyListContainer');
  const countEl = document.getElementById('preGenesyCountBadge');
  const searchInp = document.getElementById('preGenesySearchInput');
  if (!listEl) return;

  const q = (searchInp?.value || '').trim();
  const allUnlinked = getUnlinkedGiobbyOcs();
  const filtered = q
    ? allUnlinked.filter(oc => {
        const hay = [
          `OC ${oc.doc_number}`,
          oc.contact_name,
          oc.reference,
          oc.doc_date,
          ...(oc.rows || []).map(r => `${r.code || ''} ${r.description || ''}`)
        ].join(' ');
        return matchesSearchTokens(hay, q);
      })
    : allUnlinked;

  if (countEl) {
    countEl.textContent = `${filtered.length} OC non collegati`;
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:20px;">Nessun Ordine Cliente (OC) Giobby non collegato trovato${q ? ' per questa ricerca' : ''}.</div>`;
    return;
  }

  const slice = filtered.slice(0, 80);
  listEl.innerHTML = slice
    .map(oc => {
      const previewRows = (oc.rows || [])
        .filter(r => r.description && !/^Riferimento\s+a\s+/i.test(r.description))
        .slice(0, 2)
        .map(r => `${r.description}${r.qty !== null && r.qty !== undefined ? ` (${formatQty(r.qty)} ${r.um || ''})` : ''}`)
        .join(' · ');
      return `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:#fff;">
        <div style="min-width:0;flex:1;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="badge" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;">OC ${escapeHtml(oc.doc_number)}</span>
            <strong>${escapeHtml((oc.contact_name || '—').toUpperCase())}</strong>
            <span class="muted-text" style="font-size:12px;">del ${formatDateIt(oc.doc_date)}</span>
          </div>
          ${oc.reference ? `<div style="font-size:12px;color:#475569;margin-top:2px;">Rif: ${escapeHtml(oc.reference)}</div>` : ''}
          ${previewRows ? `<div style="font-size:11.5px;color:#64748b;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(previewRows)}</div>` : ''}
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-import-giobby-oc="${escapeHtml(oc.id)}" style="white-space:nowrap;">📥 Importa Commessa</button>
      </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-import-giobby-oc]').forEach(btn => {
    btn.addEventListener('click', async e => {
      const b = e.currentTarget;
      const ocDocId = b.dataset.importGiobbyOc;
      b.disabled = true;
      b.textContent = '⏳ Importazione...';
      try {
        const res = await apiFetch('/api/commesse/from-giobby', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ocDocId })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        state.commesse = data.commesse;
        state.commesse.forEach(c => syncCommessaMaterialsWithEm(c));
        renderAll();
        renderPreGenesyOcList();
        showToast(
          data.alreadyExists
            ? `Commessa ${data.commessa.quote_code} già presente.`
            : `Commessa ${data.commessa.quote_code} (${data.commessa.client_name}) importata con ${data.linkedDocsCount} documenti Giobby!`
        );
      } catch (err) {
        showToast(`Errore importazione: ${err.message}`);
        b.disabled = false;
        b.textContent = '📥 Importa Commessa';
      }
    });
  });
}

function initPreGenesyModal() {
  const openBtn = document.getElementById('openPreGenesyModalBtn');
  const overlay = document.getElementById('preGenesyModalOverlay');
  const closeBtn = document.getElementById('closePreGenesyModalBtn');
  const cancelBtn = document.getElementById('cancelPreGenesyModalBtn');
  const searchInp = document.getElementById('preGenesySearchInput');
  if (!openBtn || !overlay) return;

  const closeModal = () => overlay.classList.add('hidden');
  openBtn.addEventListener('click', () => {
    if (searchInp) searchInp.value = '';
    renderPreGenesyOcList();
    overlay.classList.remove('hidden');
    setTimeout(() => searchInp?.focus(), 50);
  });
  closeBtn?.addEventListener('click', closeModal);
  cancelBtn?.addEventListener('click', closeModal);
  overlay.addEventListener('click', e => {
    if (e.target === overlay) closeModal();
  });
  searchInp?.addEventListener('input', renderPreGenesyOcList);
}

init();

window.addEventListener('message', (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type === 'open-commessa') {
    openCommessaByIdOrCode(e.data.commessaId || e.data.quoteCode);
  }
});
