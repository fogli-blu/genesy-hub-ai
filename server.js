import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveGeminiKey, saveEnvKey } from './lib/env.js';
import {
  resolvePinAuth,
  createSessionToken,
  verifySessionToken,
  extractBearerToken
} from './lib/auth.js';
import {
  getEffectiveUserPermissions,
  canManagePermissions,
  canAccessView,
  getPermissionsState,
  savePermissionsState
} from './lib/permissions.js';
import {
  getCruscottoStatus,
  getCruscottoKpis,
  searchCommesse,
  getCommessaDetail,
  loadCruscottoStore,
  invalidateCruscottoCache,
  getStoricoAmministrazioneKeys
} from './lib/connectors/cruscotto.js';
import { getCantieriStatus, searchCantieri, getCantiereDetail } from './lib/connectors/cantieri.js';
import {
  getGiobbyLiveStatus,
  getGiobbyBilancioInventario,
  saveInventarioRettifica,
  deleteInventarioRettifica,
  warmGiobbyCache,
  syncGiobbyFtaRowRefs,
  parseDdtOrInvoiceForEm,
  createGiobbyGoodsReceipt
} from './lib/connectors/giobby-live.js';
import { getDriveAppsStatus } from './lib/connectors/drive-apps.js';
import {
  getMagazzinoListiniOverview,
  saveConciliazionePrezzo,
  publishListinoUnicoToSupabase,
  syncListinoToGiobby
} from './lib/magazzino-listini.js';
import { getCicloCommessa } from './lib/ciclo-commessa.js';
import { annotatePossibleOutItems } from './lib/inventario-usciti.js';
import { syncDirectGenesyAndGiobby } from './lib/cruscotto-sync.js';
import {
  getCruscottoOperativo,
  saveRegiaPosaOverride,
  upsertRegiaLavorazione,
  deleteRegiaLavorazione,
  includeCommessaInRegia,
  excludeOfFromCruscotto,
  saveRegiaMaterialOverride
} from './lib/cruscotto-operativo.js';
import {
  listRimanenzeResi,
  createRimanenzaReso,
  updateRimanenzaReso,
  moveLottoPartita,
  deleteRimanenzaReso,
  importRimanenze3112,
  searchSourcesForArchivio,
  findCommessaPresences
} from './lib/rimanenze-resi.js';
import { buildXlsxBuffer } from './lib/excel-export.js';
import { runAiQuery } from './lib/ai-engine.js';
import {
  getStoricoAiList,
  getStoricoAiKeys,
  isInStoricoAi,
  analyzePagamentiIntEstFromMarginalita,
  archiveToStoricoAi,
  removeFromStoricoAi,
  SALDO_CODES
} from './lib/storico-ai.js';
import { getStoricoTreElenchiAsync } from './lib/storico-tre-elenchi.js';
import { getCommesseInMagazzinoReali, saveVerificaMagazzino, setOverrideMagazzino, getVerificheMagazzino } from './lib/magazzino-commesse-reali.js';
import { verifyBattiscopaSpadaGardiniAsync, buildVerificaBattiscopaExcelSheets } from './lib/verifica-battiscopa-spada.js';
import {
  getBilancioCompetenzaAsync,
  saveBilancioOverride,
  deleteBilancioOverride,
  addAnticipoFornitore,
  deleteAnticipoFornitore
} from './lib/bilancio-competenza.js';
import { resolveDriveClientFile, resetDriveBaseDirCache, getDriveClientBaseStatus } from './lib/drive-files.js';
import {
  getCommercialistaRimanenze,
  saveCommercialistaCommessaValue,
  moveCommercialistaCommessaToStorico,
  moveCommercialistaBatchToStorico,
  searchCommercialistaValutazione
} from './lib/commercialista-rimanenze.js';
import {
  readPillarStore,
  writePillarStore,
  addRapportino,
  deleteRapportino,
  addScadenza,
  deleteScadenza,
  saveDdtPriceOverride,
  syncManualEntryFromDdtRow,
  upsertManualEconomicEntry,
  deleteManualEconomicEntry,
  excludeEconomicDoc,
  restoreExcludedEconomicDoc,
  mergeCommesse,
  unmergeCommessa,
  saveDdtProductAlias,
  deleteDdtProductAlias,
  saveHubDocAssociationAsync,
  revokeHubDocAssociationAsync,
  hydrateHubAssociationsFromDb,
  hydrateHubStateFromDb,
  setCommessaSuppliers,
  saveWarehouseMaterialLink,
  deleteWarehouseMaterialLink
} from './lib/genesy-hub-store.js';
import {
  computeMarginalitaAndCashflowAsync,
  warmMatchingContextAsync,
  getCantiereEconomicDetail,
  listScadenzeWithStatus,
  getCalendarioPose,
  listUnmappedActiveDdtRows,
  searchGiobbyDocsForAssociation,
  searchDdtUscitaForCommessa,
  getExistingDocAttributionTotal,
  searchArticlePriceCandidatesForCommessa,
  searchWarehouseCatalogForCommessa
} from './lib/genesy-hub-engine.js';
import { resetPurchasePriceCache } from './lib/connectors/purchase-prices.js';
import { getGenesyStatistiche } from './lib/connectors/genesy-stats.js';
import { getReportisticaBudget, exportReportisticaBudgetXlsx } from './lib/reportistica-budget.js';
import { getAssistenteChiusura } from './lib/assistente-chiusura.js';
import { getConcorrenzaZone, addConcorrenteZone, deleteConcorrenteZone } from './lib/concorrenza-zone.js';
import { analyzeAndSaveAppointmentNote, deleteAppointmentNote } from './lib/appuntamenti-notes.js';
import {
  getGestioneCommesse,
  updateGestioneCommessa,
  openConteggioXInExcel,
  confirmConteggioXSaved,
  getConteggioXFilePath,
  getConteggioXPreview,
  searchPricesForConteggioX,
  setConteggioXRowPriceOverride,
  setConteggioXConflictChoice,
  toggleConteggioXExcludedOcRow,
  savePlaudPdfForCommessa,
  getPlaudPdfFilePath,
  searchMerceDocsForCommessa,
  setManualMerceDocLink,
  archiveGestioneCommessaToStorico
} from './lib/gestione-commesse.js';
import { isSupabasePillarReady, sbSelect, sbInsert, sbDelete } from './lib/supabase-genesy-hub.js';
import { writeJsonAtomic, readJsonRecover } from './lib/safe-json.js';
import {
  listTickets,
  getTicketStats,
  getTicketsStorageStatus,
  getTicketRepartiConfig,
  createTicket,
  addTicketMessage,
  updateTicket,
  deleteTicket
} from './lib/tickets-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DASHBOARD_PREFS_FILE = path.join(__dirname, 'data', 'dashboard_prefs.json');

function readDashboardPrefsStore() {
  try {
    if (!fs.existsSync(DASHBOARD_PREFS_FILE)) return {};
    const parsed = readJsonRecover(DASHBOARD_PREFS_FILE);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeDashboardPrefsStore(store) {
  const dir = path.dirname(DASHBOARD_PREFS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(DASHBOARD_PREFS_FILE, store);
}

function getUserPrefsKey(user) {
  const role = String(user?.role || 'USER').trim().toUpperCase();
  const name = String(user?.user || 'default').trim();
  return `${role}:${name}`;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg']);

const NON_ADMIN_HIDDEN_COST_KEY_RX = /^(?:costo|costi|margine|guadagno|impegni_of|scostamento_materiali|unit_cost|total_cost|purchase_?price|prezzo_acquisto|prezzo_giobby|prezzo_conciliazione|prezzo_unitario|valore_unitario|valore_totale|valore_rimanenza|valore_giacenza|totale_valore|diff_prezzo|diff_prezzo_pct|tariffa_oraria|tariffe_mq|listino_acquisto)(?:_|$)/i;
const NON_ADMIN_HIDDEN_COST_SUB_RX = /(?:_costo|_costi|_margine|_guadagno|_purchase_?price|_unit_cost|_total_cost|_prezzo_acquisto)(?:_|$)/i;

function redactProductCostsForNonAdmin(value, seen = new WeakMap()) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(redactProductCostsForNonAdmin(item, seen));
    return out;
  }
  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    if (NON_ADMIN_HIDDEN_COST_KEY_RX.test(k) || NON_ADMIN_HIDDEN_COST_SUB_RX.test(k)) {
      out[k] = null;
    } else {
      out[k] = redactProductCostsForNonAdmin(v, seen);
    }
  }
  return out;
}

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN'
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const req = res.req;
  const effectivePayload = (req?._authUser && req._authUser.role !== 'ADMIN')
    ? redactProductCostsForNonAdmin(payload)
    : payload;
  const json = JSON.stringify(effectivePayload);
  if (req && acceptsGzip(req) && Buffer.byteLength(json, 'utf8') >= 4096) {
    zlib.gzip(json, (err, gz) => {
      if (res.writableEnded) return;
      if (err) {
        res.writeHead(status, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...extraHeaders
        });
        return res.end(json);
      }
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Vary': 'Accept-Encoding',
        'Cache-Control': 'no-store',
        ...extraHeaders
      });
      res.end(gz);
    });
    return;
  }
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(json);
}

function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new Error('Payload troppo grande'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function getAuthenticatedUser(req, config) {
  const token = extractBearerToken(req);
  if (!token) return null;
  return verifySessionToken(token, config);
}

const loginAttempts = new Map();

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || (now - entry.firstAt) > 15 * 60 * 1000) {
    return { allowed: true };
  }
  if (entry.count >= 10) {
    return { allowed: false, retryAfterSec: Math.ceil((15 * 60 * 1000 - (now - entry.firstAt)) / 1000) };
  }
  return { allowed: true };
}

function getClientIpForRateLimit(req) {
  // Su proxy fidati (es. Render), l'IP reale viene aggiunto in coda a X-Forwarded-For;
  // in locale usiamo direttamente remoteAddress per impedire spoofing via header.
  if (process.env.RENDER || process.env.TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (xff.length > 0) return xff[xff.length - 1];
  }
  return String(req.socket?.remoteAddress || 'unknown').trim();
}

function recordFailedLogin(ip) {
  const now = Date.now();
  if (loginAttempts.size > 2000) {
    for (const [k, v] of loginAttempts.entries()) {
      if ((now - v.firstAt) > 15 * 60 * 1000) loginAttempts.delete(k);
    }
    if (loginAttempts.size > 2000) loginAttempts.clear();
  }
  const entry = loginAttempts.get(ip);
  if (!entry || (now - entry.firstAt) > 15 * 60 * 1000) {
    loginAttempts.set(ip, { count: 1, firstAt: now });
  } else {
    entry.count++;
  }
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const urlPath = parsedUrl.pathname;

  if (urlPath === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  if (req.method === 'OPTIONS' && urlPath === '/api/hub/commercialista-rimanenze/drive-file') {
    const origin = req.headers.origin || '*';
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '86400'
    });
    return res.end();
  }

  if (urlPath === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, status: 'up', ts: new Date().toISOString() });
  }

  const config = loadConfig();

  if (urlPath.startsWith('/api/')) {
    try {
      // 1. Auth endpoints
      if (urlPath === '/api/auth/login' && req.method === 'POST') {
        const clientIp = getClientIpForRateLimit(req);
        const rl = checkLoginRateLimit(clientIp);
        if (!rl.allowed) {
          return sendJson(res, 429, { ok: false, error: `Troppi tentativi falliti. Riprova tra ${rl.retryAfterSec} secondi.` });
        }
        const body = await readJsonBody(req);
        const authRes = resolvePinAuth(body.pin, config);
        if (!authRes.ok) {
          recordFailedLogin(clientIp);
          return sendJson(res, 401, { ok: false, error: authRes.error });
        }
        loginAttempts.delete(clientIp);
        const token = createSessionToken(authRes, config);
        const perms = getEffectiveUserPermissions(authRes, config);
        const isHttps = Boolean(process.env.RENDER) || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
        const secureAttr = isHttps ? '; Secure' : '';
        return sendJson(
          res,
          200,
          { ok: true, user: { role: authRes.role, user: authRes.user, label: authRes.label, ...perms } },
          { 'Set-Cookie': `ai_hub_token=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax${secureAttr}; Max-Age=86400` }
        );
      }

      if (urlPath === '/api/auth/logout' && req.method === 'POST') {
        const isHttps = Boolean(process.env.RENDER) || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
        const secureAttr = isHttps ? '; Secure' : '';
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': `ai_hub_token=; HttpOnly; Path=/; SameSite=Lax${secureAttr}; Max-Age=0` }
        );
      }

      const user = getAuthenticatedUser(req, config);
      if (!user) {
        return sendJson(res, 401, { ok: false, error: 'Autenticazione richiesta.' });
      }
      req._authUser = user;

      const NON_ADMIN_ALLOWED_WRITES = new Set([
        '/api/auth/logout',
        '/api/hub/dashboard-prefs',
        '/api/query',
        '/api/hub/export-table.xlsx',
        '/api/hub/tickets'
      ]);
      const isNonAdminTicketWrite = (
        (req.method === 'POST' && urlPath.startsWith('/api/hub/tickets/') && urlPath.endsWith('/messages')) ||
        (req.method === 'PATCH' && urlPath.startsWith('/api/hub/tickets/'))
      );
      if (
        user.role !== 'ADMIN' &&
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
        !NON_ADMIN_ALLOWED_WRITES.has(urlPath) &&
        !isNonAdminTicketWrite
      ) {
        return sendJson(res, 403, { ok: false, error: 'Accesso in sola lettura: solo Admin può modificare i dati.' });
      }

      if (urlPath === '/api/auth/me' && req.method === 'GET') {
        const perms = getEffectiveUserPermissions(user, config);
        return sendJson(res, 200, { ok: true, user: { ...user, ...perms } });
      }

      if (urlPath === '/api/hub/permissions' && req.method === 'GET') {
        if (!canManagePermissions(user, config)) {
          return sendJson(res, 403, { ok: false, error: 'Solo Fulvio, Daniel e Francesco possono gestire ruoli e permessi.' });
        }
        return sendJson(res, 200, getPermissionsState(config));
      }

      if (urlPath === '/api/hub/permissions' && req.method === 'POST') {
        if (!canManagePermissions(user, config)) {
          return sendJson(res, 403, { ok: false, error: 'Solo Fulvio, Daniel e Francesco possono modificare ruoli e permessi.' });
        }
        const body = await readJsonBody(req);
        const out = savePermissionsState(body, user, config);
        return sendJson(res, out.status || (out.ok ? 200 : 400), out);
      }

      // Controllo permessi vista lato backend
      const routeViewMap = [
        ['/api/hub/marginalita', 'marginalita'],
        ['/api/hub/cantiere-economico', 'marginalita'],
        ['/api/hub/rapportini', 'rapportini'],
        ['/api/hub/listini', 'rapportini'],
        ['/api/hub/scadenze', 'scadenze'],
        ['/api/hub/calendario-pose', 'calendario-pose'],
        ['/api/hub/cruscotto-operativo', 'cruscotto-op'],
        ['/api/hub/ciclo-commessa', 'ciclo-commessa'],
        ['/api/hub/magazzino-listini', 'magazzino-listini'],
        ['/api/hub/ddt-aliases', 'magazzino-listini'],
        ['/api/hub/inventario-bilancio', 'inventario'],
        ['/api/hub/storico-ai', 'storico-ai'],
        ['/api/hub/bilancio-commesse', 'bilancio-commesse'],
        ['/api/hub/commercialista-rimanenze', 'bilancio-commesse'],
        ['/api/hub/rimanenze-resi', 'rimanenze-resi'],
        ['/api/hub/commessa/', 'rimanenze-resi'],
        ['/api/genesy/stats', 'genesy-stats'],
        ['/api/commerciale/gestione-commesse', 'gestione-commesse'],
        ['/api/hub/tickets', 'tickets']
      ];
      const matchedRoute = routeViewMap.find(([prefix]) => urlPath.startsWith(prefix));
      if (matchedRoute && !canAccessView(user, matchedRoute[1], config)) {
        return sendJson(res, 403, { ok: false, error: `Accesso non autorizzato alla sezione "${matchedRoute[1]}".` });
      }
      if (urlPath.startsWith('/api/nc/') && urlPath !== '/api/nc/auth/session' && !canAccessView(user, 'cruscotto-op', config)) {
        return sendJson(res, 403, { ok: false, error: 'Accesso non autorizzato a Cruscotto Operativo.' });
      }

      if (urlPath === '/api/hub/dashboard-prefs' && req.method === 'GET') {
        const store = readDashboardPrefsStore();
        const key = getUserPrefsKey(user);
        return sendJson(res, 200, { ok: true, prefs: store[key] || null });
      }

      if (urlPath === '/api/hub/dashboard-prefs' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const prefs = body?.prefs;
        if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
          return sendJson(res, 400, { ok: false, error: 'Preferenze non valide.' });
        }
        const sanitized = {
          visibleViews: Array.isArray(prefs.visibleViews) ? prefs.visibleViews.map(String).slice(0, 30) : null,
          viewOrder: Array.isArray(prefs.viewOrder) ? prefs.viewOrder.map(String).slice(0, 30) : null,
          defaultView: typeof prefs.defaultView === 'string' ? prefs.defaultView.slice(0, 50) : 'ai',
          showKpiBar: prefs.showKpiBar !== false,
          showQuickPrompts: prefs.showQuickPrompts !== false,
          showSavedQueries: prefs.showSavedQueries !== false,
          showExplorer: prefs.showExplorer !== false,
          updatedAt: Date.now()
        };
        const store = readDashboardPrefsStore();
        store[getUserPrefsKey(user)] = sanitized;
        writeDashboardPrefsStore(store);
        return sendJson(res, 200, { ok: true, prefs: sanitized });
      }

      // 2. Status & Settings
      if (urlPath === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          geminiConfigured: Boolean(String(config.GEMINI_API_KEY || '').trim()),
          geminiModel: config.GEMINI_MODEL || 'gemini-3.5-flash-lite',
          groqConfigured: Boolean(String(config.GROQ_API_KEY || '').trim()),
          groqModel: config.GROQ_MODEL || 'openai/gpt-oss-120b',
          cruscotto: getCruscottoStatus(config),
          cantieri: getCantieriStatus(config),
          giobbyLive: getGiobbyLiveStatus(config),
          driveApps: getDriveAppsStatus(config),
          driveClient: getDriveClientBaseStatus(config)
        });
      }

      if (urlPath === '/api/settings/gemini' && req.method === 'POST') {
        if (user.role !== 'ADMIN') {
          return sendJson(res, 403, { ok: false, error: 'Solo Admin può modificare le impostazioni.' });
        }
        const body = await readJsonBody(req);
        const key = String(body.apiKey || '').trim();
        if (!key) {
          return sendJson(res, 400, { ok: false, error: 'API Key non valida.' });
        }
        saveGeminiKey(key);
        return sendJson(res, 200, { ok: true, message: 'GEMINI_API_KEY salvata in .env.local' });
      }

      if (urlPath === '/api/settings/groq' && req.method === 'POST') {
        if (user.role !== 'ADMIN') {
          return sendJson(res, 403, { ok: false, error: 'Solo Admin può modificare le impostazioni.' });
        }
        const body = await readJsonBody(req);
        const key = String(body.apiKey || '').trim();
        if (!key) {
          return sendJson(res, 400, { ok: false, error: 'API Key Groq non valida.' });
        }
        saveEnvKey('GROQ_API_KEY', key);
        return sendJson(res, 200, { ok: true, message: 'GROQ_API_KEY salvata in .env.local' });
      }

      if (urlPath === '/api/settings/drive' && req.method === 'POST') {
        if (user.role !== 'ADMIN') {
          return sendJson(res, 403, { ok: false, error: 'Solo Admin può modificare le impostazioni.' });
        }
        const body = await readJsonBody(req);
        let drivePath = String(body.drivePath ?? '').trim();
        if (/^[A-Za-z]$/.test(drivePath)) {
          drivePath = `${drivePath.toUpperCase()}:`;
        } else if (/^[A-Za-z]:$/.test(drivePath)) {
          drivePath = drivePath.toUpperCase();
        }
        saveEnvKey('DRIVE_CLIENT_BASE', drivePath);
        resetDriveBaseDirCache();
        const updatedConfig = loadConfig();
        const driveClient = getDriveClientBaseStatus(updatedConfig);
        const msg = drivePath
          ? (driveClient.available
              ? `Indirizzo Drive salvato (${drivePath}). Cartella rilevata: ${driveClient.resolvedBase}`
              : `Indirizzo Drive salvato (${drivePath}), ma al momento non è raggiungibile su questo server. Verifica che Google Drive/rete sia avviato e che la lettera non sia occupata da USB/dischi esterni.`)
          : 'Indirizzo Drive ripristinato su rilevamento automatico (C:–Z:).';
        return sendJson(res, 200, { ok: true, message: msg, driveClient });
      }

      // 3. KPIs & Data Explorer
      if (urlPath === '/api/kpis' && req.method === 'GET') {
        return sendJson(res, 200, getCruscottoKpis(user, config));
      }

      if (urlPath === '/api/explorer' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const filter = (parsedUrl.searchParams.get('filter') || 'all').toLowerCase();
        const limit = Math.min(Math.max(Number(parsedUrl.searchParams.get('limit')) || 40, 1), 80);

        await warmMatchingContextAsync(user, config);
        const commRes = searchCommesse({ query: q, limit: 50 }, user, config);
        const cantRes = searchCantieri({ query: q, limit: 50 }, user, config);
        const commesse = commRes?.ok ? (commRes.commesse || []) : [];
        const cantieri = cantRes?.ok ? (cantRes.cantieri || []) : [];

        const storicoKeys = getStoricoAmministrazioneKeys(config);
        const norm = (v) => String(v || '').toLowerCase().trim();
        const toIsoDate = (v) => {
          const s = String(v || '').trim();
          if (!s) return '';
          const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
          const it = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
          if (it) return `${it[3]}-${it[2]}-${it[1]}`;
          return '';
        };
        const byCode = new Map();
        const items = [];

        for (const c of commesse) {
          const item = {
            kind: 'commessa',
            id: c.id,
            quote_code: c.quote_code || c.id,
            client_name: c.client_name || 'Cliente N/D',
            sede_code: c.sede_code || '',
            quote_date: c.quote_date || '',
            is_new: Boolean(c.is_new),
            operational_status: c.operational_status || '',
            materials_count: c.materials_count || 0,
            stato_fatturazione: c.stato_fatturazione || null,
            cantiere_id: null,
            cantiere_nome: null,
            cantiere_indirizzo: '',
            cantiere_stato: '',
            cantiere_posatore: '',
            sort_date: toIsoDate(c.quote_date)
          };
          const k1 = norm(c.quote_code);
          const k2 = norm(c.id);
          if (k1) byCode.set(k1, item);
          if (k2) byCode.set(k2, item);
          items.push(item);
        }

        for (const ct of cantieri) {
          if (isInStoricoAi(storicoKeys, ct.codice_commessa, ct.id)) continue;
          const k = norm(ct.codice_commessa);
          let matched = k ? byCode.get(k) : null;
          if (!matched && k) {
            const extra = searchCommesse({ query: ct.codice_commessa, limit: 5 }, user, config);
            const exact = (extra?.commesse || []).find(c => norm(c.quote_code) === k || norm(c.id) === k);
            if (exact) {
              matched = {
                kind: 'commessa',
                id: exact.id,
                quote_code: exact.quote_code || exact.id,
                client_name: exact.client_name || 'Cliente N/D',
                sede_code: exact.sede_code || '',
                quote_date: exact.quote_date || '',
                is_new: Boolean(exact.is_new),
                operational_status: exact.operational_status || '',
                materials_count: exact.materials_count || 0,
                stato_fatturazione: exact.stato_fatturazione || null,
                cantiere_id: null,
                cantiere_nome: null,
                cantiere_indirizzo: '',
                cantiere_stato: '',
                cantiere_posatore: '',
                sort_date: toIsoDate(exact.quote_date)
              };
              byCode.set(k, matched);
              items.push(matched);
            }
          }
          if (matched) {
            matched.kind = 'both';
            matched.cantiere_id = ct.id;
            matched.cantiere_nome = ct.nome || ct.cliente || '';
            matched.cantiere_indirizzo = ct.indirizzo || '';
            matched.cantiere_stato = ct.stato || '';
            matched.cantiere_posatore = ct.posatore || '';
            if (!matched.stato_fatturazione && ct.stato_fatturazione) {
              matched.stato_fatturazione = ct.stato_fatturazione;
            }
            if (!matched.sort_date && ct.data_inizio) {
              matched.sort_date = toIsoDate(ct.data_inizio);
            }
          } else {
            items.push({
              kind: 'cantiere',
              id: ct.id,
              quote_code: ct.codice_commessa || '',
              client_name: ct.nome || ct.cliente || ct.id,
              sede_code: '',
              quote_date: ct.data_inizio || '',
              is_new: false,
              operational_status: '',
              materials_count: 0,
              stato_fatturazione: ct.stato_fatturazione || null,
              cantiere_id: ct.id,
              cantiere_nome: ct.nome || ct.cliente || ct.id,
              cantiere_indirizzo: ct.indirizzo || '',
              cantiere_stato: ct.stato || '',
              cantiere_posatore: ct.posatore || '',
              sort_date: toIsoDate(ct.data_inizio)
            });
          }
        }

        let filtered = items;
        if (filter === 'con_cantiere') {
          filtered = items.filter(it => it.kind === 'both' || it.kind === 'cantiere');
        } else if (filter === 'solo_commesse') {
          filtered = items.filter(it => it.kind === 'commessa');
        }

        filtered.sort((a, b) => String(b.sort_date || '').localeCompare(String(a.sort_date || '')));
        return sendJson(res, 200, {
          ok: true,
          total: filtered.length,
          items: filtered.slice(0, limit)
        });
      }

      if (urlPath === '/api/commesse' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const status = parsedUrl.searchParams.get('status') || '';
        const sede = parsedUrl.searchParams.get('sede') || '';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 25;
        return sendJson(res, 200, searchCommesse({ query: q, status, sede, limit }, user, config));
      }

      if (urlPath.startsWith('/api/commesse/') && req.method === 'GET') {
        const id = decodeURIComponent(urlPath.slice('/api/commesse/'.length));
        return sendJson(res, 200, getCommessaDetail(id, user, config));
      }

      if (urlPath === '/api/cantieri' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 25;
        return sendJson(res, 200, searchCantieri({ query: q, limit }, user, config));
      }

      if (urlPath.startsWith('/api/cantieri/') && req.method === 'GET') {
        const id = decodeURIComponent(urlPath.slice('/api/cantieri/'.length));
        return sendJson(res, 200, getCantiereDetail(id, user, config));
      }

      // 4. Genesy Hub Suite (Marginalità, Listini Posa, Rapportini, Scadenzario)
      const csvCell = (val) => {
        if (typeof val === 'number') return String(val).replace('.', ',');
        const s = String(val ?? '').replace(/\r?\n/g, ' ');
        return `"${s.replace(/"/g, '""')}"`;
      };
      const sendCsv = (filename, rows) => {
        const body = '\uFEFF' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store'
        });
        res.end(body);
      };
      const sendXlsx = (filename, { sheetName = 'Dati', headers = [], rows = [], sheets = null }) => {
        const buf = buildXlsxBuffer({ sheetName, headers, rows, sheets });
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': buf.length
        });
        res.end(buf);
      };

      const computeScopedMarginalita = async (q, stato, scope = '', limit = 60) => {
        const sc = String(scope || '').toLowerCase().trim();
        const subMap = {
          storico_amministrazione: 'amministrazione',
          storico_magazzino: 'magazzino',
          storico_cantiere: 'cantiere'
        };
        if (!subMap[sc]) {
          return computeMarginalitaAndCashflowAsync({ query: q, stato, storicoScope: scope, limit }, user, config);
        }
        const [full, tre] = await Promise.all([
          computeMarginalitaAndCashflowAsync({ query: q, stato, storicoScope: 'all', limit: 2000 }, user, config),
          getStoricoTreElenchiAsync({}, user, config)
        ]);
        const allowedKeys = tre.keySets?.[subMap[sc]] || new Set();
        const filtered = (full.cantieri || []).filter(c => {
          const k1 = String(c.codice || '').toLowerCase().trim();
          const k2 = String(c.id || '').toLowerCase().trim();
          return (k1 && allowedKeys.has(k1)) || (k2 && allowedKeys.has(k2));
        });
        const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const totRic = r2(filtered.reduce((s, c) => s + (Number(c.ricavo_previsto) || 0), 0));
        const totFtv = r2(filtered.reduce((s, c) => s + (Number(c.fatturato_ftv) || 0), 0));
        const totDoc = r2(filtered.reduce((s, c) => s + (Number(c.costo_documentato) || 0), 0));
        const totOf = r2(filtered.reduce((s, c) => s + (Number(c.costo_materiali_of) || 0), 0));
        const totDdt = r2(filtered.reduce((s, c) => s + (Number(c.costo_materiali_ddt) || 0), 0));
        const totMan = r2(filtered.reduce((s, c) => s + (Number(c.costo_manuale) || 0), 0));
        const totMarg = r2(filtered.reduce((s, c) => s + (Number(c.margine_euro) || 0), 0));
        return {
          ...full,
          summary: {
            ...(full.summary || {}),
            totale_cantieri: filtered.length,
            totale_ricavi: totRic,
            totale_fatturato_ftv: totFtv,
            totale_costi_documentati: totDoc,
            totale_impegni_of: totOf,
            totale_costi_stimati: totDdt,
            totale_costi_manuali: totMan,
            totale_margine: totMarg
          },
          cantieri: filtered.slice(0, Math.min(Math.max(Number(limit) || 60, 1), 500))
        };
      };

      const buildMarginalitaExportRows = async (q, stato, scope = '') => {
        const data = await computeScopedMarginalita(q, stato, scope, 300);
        const headers = ['Cantiere / Cliente', 'Codice', 'Agente', 'Stato SAL', 'Ricavo Previsto (€)', 'Fatturato Reale FTV (€)', 'Costi Materiali OF (€)', 'Stima Materiali DDT (€)', 'Posa Interna (€)', 'Posa Artigiani (€)', 'Costi Manuali (€)', 'Costo Totale (€)', 'Margine Previsto (€)', 'Guadagno Realizzato (€)', 'Margine %'];
        const rows = (data.cantieri || []).map(c => [
          c.titolo, c.codice, c.agente, c.stato_sal,
          c.ricavo_previsto, c.fatturato_ftv, c.costo_materiali_of, c.costo_materiali_ddt,
          c.costo_posa_interno, c.costo_posa_artigiani, c.costo_manuale || 0,
          c.costo_totale, c.margine_euro, c.guadagno_realizzato ?? 0, c.margine_pct ?? ''
        ]);
        return { headers, rows };
      };

      if (urlPath === '/api/hub/marginalita' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const stato = parsedUrl.searchParams.get('stato') || '';
        const scope = parsedUrl.searchParams.get('scope') || '';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 60;
        return sendJson(res, 200, await computeScopedMarginalita(q, stato, scope, limit));
      }

      if (urlPath === '/api/hub/marginalita/export.csv' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const stato = parsedUrl.searchParams.get('stato') || '';
        const scope = parsedUrl.searchParams.get('scope') || '';
        const { headers, rows } = await buildMarginalitaExportRows(q, stato, scope);
        return sendCsv(`marginalita_cantieri_${new Date().toISOString().slice(0, 10)}.csv`, [headers, ...rows]);
      }

      if (urlPath === '/api/hub/marginalita/export.xlsx' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const stato = parsedUrl.searchParams.get('stato') || '';
        const scope = parsedUrl.searchParams.get('scope') || '';
        const { headers, rows } = await buildMarginalitaExportRows(q, stato, scope);
        return sendXlsx(`marginalita_cantieri_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Marginalita', headers, rows });
      }

      if (urlPath === '/api/hub/cantiere-economico' && req.method === 'GET') {
        const id = parsedUrl.searchParams.get('id') || '';
        const liveFta = parsedUrl.searchParams.get('live_fta') === '1';
        const sede = parsedUrl.searchParams.get('sede') || 'romagna';
        const out = await getCantiereEconomicDetail(id, { liveFta, sede }, user, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/export.csv' && req.method === 'GET') {
        const id = parsedUrl.searchParams.get('id') || '';
        const liveFta = parsedUrl.searchParams.get('live_fta') === '1';
        const out = await getCantiereEconomicDetail(id, { liveFta }, user, config);
        if (!out.ok) return sendJson(res, 404, out);
        const c = out.cantiere;
        const rows = [
          ['REPORT ECONOMICO CANTIERE', c.titolo, c.codice || ''],
          ['Ricavo Previsto (€)', c.ricavo_previsto, 'Fatturato Imponibile (€)', c.fatturato_imponibile, 'IVA (€)', c.fatturato_iva, 'Fatturato Lordo (€)', c.fatturato_lordo, 'Costi Totali Netto IVA (€)', c.costo_totale, 'Margine Effettivo (€)', c.guadagno_realizzato ?? 'Da verificare'],
          [],
          ['=== DOCUMENTI DI VENDITA ==='],
          ['Tipo', 'Numero', 'Data', 'Cliente / Soggetto', 'Descrizione', 'Importo (€)', 'Stato', 'Fonte'],
          ...out.vendite.map(v => [v.tipo, v.doc_number, v.doc_date, v.partner, v.description, v.amount, v.status, v.source]),
          [],
          ['=== DOCUMENTI E COSTI DI ACQUISTO ==='],
          ['Tipo', 'Numero', 'Data', 'Fornitore / Esecutore', 'Descrizione', 'Importo (€)', 'Stato', 'Fonte'],
          ...out.acquisti.map(a => [a.tipo, a.doc_number, a.doc_date, a.partner, a.description, a.amount, a.status, a.source]),
          [],
          ['=== DETTAGLIO RIGHE DDT ==='],
          ['DDT', 'Data', 'Codice Articolo', 'Articolo', 'Q.tà', 'U.M.', 'Prezzo Unit. (€)', 'Totale (€)', 'Fonte']
        ];
        for (const d of (out.ddt_dettaglio || [])) {
          for (const r of (d.rows || [])) {
            rows.push([d.doc_number, d.doc_date, r.code, r.description, r.qty, r.uom, r.unit_price, r.total, r.source]);
          }
        }
        const safeCode = String(c.codice || c.id || 'cantiere').replace(/[^a-z0-9_-]/gi, '_');
        return sendCsv(`cantiere_${safeCode}_${new Date().toISOString().slice(0, 10)}.csv`, rows);
      }

      if (urlPath === '/api/hub/cantiere-economico/ddt-price' && req.method === 'POST') {
        const body = await readJsonBody(req);
        saveDdtPriceOverride(body, user, config);
        let out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: body.live_fta === true }, user, config);
        if (out.ok && body.row_key) {
          for (const d of (out.ddt_dettaglio || [])) {
            const matchedRow = (d.rows || []).find(r => r.row_key === body.row_key);
            if (matchedRow) {
              const synced = syncManualEntryFromDdtRow({
                cantiere_id: body.cantiere_id,
                doc_number: d.doc_number,
                description: matchedRow.description,
                qty: matchedRow.qty,
                uom: matchedRow.uom,
                total: matchedRow.total
              }, user, config);
              if (synced) {
                out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: body.live_fta === true }, user, config);
              }
              break;
            }
          }
        }
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/search-fta' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const { searchGiobbyPurchaseInvoicesForModal } = await import('./lib/nc/giobby-sync.js');
        const out = await searchGiobbyPurchaseInvoicesForModal(config, { query: q });
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/manual-entry' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const saved = upsertManualEconomicEntry(body, user, config);
        if (!saved) return sendJson(res, 400, { ok: false, error: 'Dati non validi' });
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: body.live_fta === true }, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/manual-entry' && req.method === 'DELETE') {
        const cid = parsedUrl.searchParams.get('cantiere_id') || '';
        const id = parsedUrl.searchParams.get('id') || '';
        const deleted = deleteManualEconomicEntry(cid, id, config);
        const out = await getCantiereEconomicDetail(cid, { liveFta: false }, user, config);
        return sendJson(res, deleted && out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/merge' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const merged = mergeCommesse(body.primary_id, body.child_ids || body.child_id, config);
        if (!merged) return sendJson(res, 400, { ok: false, error: 'Seleziona un ordine valido da accorpare.' });
        const out = await getCantiereEconomicDetail(body.primary_id, { liveFta: body.live_fta === true }, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/merge' && req.method === 'DELETE') {
        const pid = parsedUrl.searchParams.get('primary_id') || '';
        const ch = parsedUrl.searchParams.get('child_id') || '';
        const ok = unmergeCommessa(pid, ch, config);
        const out = await getCantiereEconomicDetail(pid, { liveFta: false }, user, config);
        return sendJson(res, ok && out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/exclude-doc' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const ok = excludeEconomicDoc(body.cantiere_id, body.doc_id, config);
        if (!ok) return sendJson(res, 400, { ok: false, error: 'Dati non validi' });
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: body.live_fta === true }, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/exclude-doc' && req.method === 'DELETE') {
        const cid = parsedUrl.searchParams.get('cantiere_id') || '';
        const did = parsedUrl.searchParams.get('doc_id') || '*';
        const ok = restoreExcludedEconomicDoc(cid, did, config);
        const out = await getCantiereEconomicDetail(cid, { liveFta: false }, user, config);
        return sendJson(res, ok && out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/search-docs' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const docType = parsedUrl.searchParams.get('doc_type') || '';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const dateFrom = parsedUrl.searchParams.get('date_from') || '';
        const dateTo = parsedUrl.searchParams.get('date_to') || '';
        const minAmount = parsedUrl.searchParams.get('min_amount') ?? '';
        const maxAmount = parsedUrl.searchParams.get('max_amount') ?? '';
        const cantiereId = parsedUrl.searchParams.get('cantiere_id') || '';
        const includePre2026 = parsedUrl.searchParams.get('pre2026') === '1' || parsedUrl.searchParams.get('pre2026') === 'true';
        const onlyUnlinked = parsedUrl.searchParams.get('unlinked') === '1';
        const out = searchGiobbyDocsForAssociation({
          query: q, docType, supplier, dateFrom, dateTo, minAmount, maxAmount, cantiereId,
          includePre2026, onlyUnlinked, limit: 50
        }, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/search-ddt' && req.method === 'GET') {
        const out = searchDdtUscitaForCommessa({
          cantiereId: parsedUrl.searchParams.get('cantiere_id') || '',
          commessaCode: parsedUrl.searchParams.get('commessa_code') || '',
          ocRef: parsedUrl.searchParams.get('oc_ref') || '',
          ddtNumber: parsedUrl.searchParams.get('ddt_number') || '',
          client: parsedUrl.searchParams.get('client') || '',
          dateFrom: parsedUrl.searchParams.get('date_from') || '',
          dateTo: parsedUrl.searchParams.get('date_to') || '',
          article: parsedUrl.searchParams.get('article') || ''
        }, user, config);
        return sendJson(res, 200, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/suppliers' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const checkAccess = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const saved = setCommessaSuppliers(body.cantiere_id, body.suppliers || [], user, config);
        if (!saved.ok) return sendJson(res, 400, saved);
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cantiere-economico/search-article-prices' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const uom = parsedUrl.searchParams.get('uom') || '';
        return sendJson(res, 200, searchArticlePriceCandidatesForCommessa({ query: q, supplier, uom, limit: 25 }, config));
      }

      if (urlPath === '/api/hub/cantiere-economico/article-alias' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const checkAccess = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const alias = saveDdtProductAlias(body, user, config);
        resetPurchasePriceCache();
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, { ...out, alias });
      }

      if (urlPath === '/api/hub/cantiere-economico/article-alias' && req.method === 'DELETE') {
        const cid = parsedUrl.searchParams.get('cantiere_id') || '';
        const key = parsedUrl.searchParams.get('key') || '';
        const checkAccess = await getCantiereEconomicDetail(cid, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const deleted = deleteDdtProductAlias(key, config);
        resetPurchasePriceCache();
        const out = await getCantiereEconomicDetail(cid, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, { ...out, deleted });
      }

      if (urlPath === '/api/hub/cantiere-economico/search-warehouse' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const wh = parsedUrl.searchParams.get('warehouse') || 'all';
        return sendJson(res, 200, searchWarehouseCatalogForCommessa({ query: q, warehouse: wh, limit: 35 }, config));
      }

      if (urlPath === '/api/hub/cantiere-economico/warehouse-link' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const checkAccess = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const saved = saveWarehouseMaterialLink(body, user, config);
        if (!saved.ok) return sendJson(res, 400, saved);
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, { ...out, link: saved.link });
      }

      if (urlPath === '/api/hub/cantiere-economico/warehouse-link' && req.method === 'DELETE') {
        const cid = parsedUrl.searchParams.get('cantiere_id') || '';
        const rk = parsedUrl.searchParams.get('row_key') || '';
        const checkAccess = await getCantiereEconomicDetail(cid, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const deleted = deleteWarehouseMaterialLink(cid, rk, config);
        const out = await getCantiereEconomicDetail(cid, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, { ...out, deleted });
      }

      if (urlPath === '/api/hub/cantiere-economico/associate-doc' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const checkAccess = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const existingAttributedTotal = getExistingDocAttributionTotal(body.doc_id, body.giobby_id, body.cantiere_id, config);
        const saved = await saveHubDocAssociationAsync(body, user, config, { existingAttributedTotal });
        if (!saved.ok) return sendJson(res, saved.status || 400, saved);
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, { ...out, association: saved.association });
      }

      if (urlPath === '/api/hub/cantiere-economico/revoke-doc' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const checkAccess = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        if (!checkAccess.ok) return sendJson(res, 403, { ok: false, error: checkAccess.error || 'Commessa non accessibile.' });
        const rev = await revokeHubDocAssociationAsync(body.assoc_id, body.reason, user, config);
        if (!rev.ok) return sendJson(res, rev.status || 400, rev);
        const out = await getCantiereEconomicDetail(body.cantiere_id, { liveFta: false }, user, config);
        return sendJson(res, out.ok ? 200 : 400, { ...out, association: rev.association });
      }

      if (urlPath === '/api/hub/listini' && req.method === 'GET') {
        const store = readPillarStore(config);
        return sendJson(res, 200, { ok: true, listini_posa: store.listini_posa });
      }

      if (urlPath === '/api/hub/listini' && req.method === 'POST') {
        if (user.role !== 'ADMIN') {
          return sendJson(res, 403, { ok: false, error: 'Solo Admin può modificare i listini posa.' });
        }
        const body = await readJsonBody(req);
        const store = readPillarStore(config);
        if (body.listini_posa) {
          store.listini_posa = body.listini_posa;
          writePillarStore(store);
        }
        return sendJson(res, 200, { ok: true, listini_posa: store.listini_posa });
      }

      if (urlPath === '/api/hub/rapportini' && req.method === 'GET') {
        let items = (await isSupabasePillarReady(config))
          ? (await sbSelect('gh_rapportini_posa', 'created_at', config)) || []
          : (readPillarStore(config).rapportini_posa || []);
        if (user.role !== 'ADMIN') {
          const me = String(user.user || '').toLowerCase();
          items = items.filter(r => String(r.created_by || '').toLowerCase() === me);
        }
        return sendJson(res, 200, { ok: true, rapportini: items });
      }

      if (urlPath === '/api/hub/rapportini' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const created = addRapportino(body, user, config);
        if (await isSupabasePillarReady(config)) {
          await sbInsert('gh_rapportini_posa', created, config);
        }
        return sendJson(res, 200, { ok: true, rapportino: created });
      }

      if (urlPath.startsWith('/api/hub/rapportini/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/rapportini/'.length));
        const okLocal = deleteRapportino(id, config);
        const okSb = (await isSupabasePillarReady(config)) ? await sbDelete('gh_rapportini_posa', id, config) : false;
        return sendJson(res, (okLocal || okSb) ? 200 : 404, { ok: okLocal || okSb });
      }

      if (urlPath === '/api/hub/scadenze' && req.method === 'GET') {
        if (await isSupabasePillarReady(config)) {
          const rows = (await sbSelect('gh_scadenze_sicurezza', 'data_scadenza', config)) || [];
          const now = Date.now();
          const scadenze = rows.map(s => {
            const expMs = Date.parse(s.data_scadenza);
            const giorni_residui = Number.isNaN(expMs) ? null : Math.ceil((expMs - now) / (24 * 60 * 60 * 1000));
            const stato = giorni_residui === null ? 'DA_VERIFICARE' : giorni_residui < 0 ? 'SCADUTO' : giorni_residui <= 30 ? 'IN_SCADENZA' : 'VALIDO';
            return { ...s, giorni_residui, stato };
          });
          return sendJson(res, 200, { ok: true, scadenze });
        }
        return sendJson(res, 200, { ok: true, scadenze: listScadenzeWithStatus(config) });
      }

      if (urlPath === '/api/hub/scadenze' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const created = addScadenza(body, user, config);
        if (await isSupabasePillarReady(config)) {
          await sbInsert('gh_scadenze_sicurezza', created, config);
        }
        return sendJson(res, 200, { ok: true, scadenza: created });
      }

      if (urlPath.startsWith('/api/hub/scadenze/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/scadenze/'.length));
        const okLocal = deleteScadenza(id, config);
        const okSb = (await isSupabasePillarReady(config)) ? await sbDelete('gh_scadenze_sicurezza', id, config) : false;
        return sendJson(res, (okLocal || okSb) ? 200 : 404, { ok: okLocal || okSb });
      }

      // 4b. Chat Interna a Ticket (Magazzino / Amministrazione / Commerciali)
      if (urlPath === '/api/hub/tickets' && req.method === 'GET') {
        const stato = parsedUrl.searchParams.get('stato') || 'ATTIVI';
        const reparto = parsedUrl.searchParams.get('reparto') || 'TUTTI';
        const q = parsedUrl.searchParams.get('q') || '';
        const [tickets, stats, storage] = await Promise.all([
          listTickets({ stato, reparto, q }, config),
          getTicketStats(config),
          getTicketsStorageStatus(config)
        ]);
        return sendJson(res, 200, { ok: true, tickets, stats, storage, reparti: getTicketRepartiConfig(config) });
      }

      if (urlPath === '/api/hub/tickets' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const created = await createTicket(body, user, config);
        return sendJson(res, 200, { ok: true, ticket: created });
      }

      if (urlPath.startsWith('/api/hub/tickets/') && urlPath.endsWith('/messages') && req.method === 'POST') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/tickets/'.length, -'/messages'.length));
        const body = await readJsonBody(req);
        const msg = await addTicketMessage(id, body, user, config);
        if (!msg) return sendJson(res, 404, { ok: false, error: 'Ticket non trovato.' });
        return sendJson(res, 200, { ok: true, message: msg });
      }

      if (urlPath.startsWith('/api/hub/tickets/') && req.method === 'PATCH') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/tickets/'.length));
        const body = await readJsonBody(req);
        const updated = await updateTicket(id, body, user, config);
        if (!updated) return sendJson(res, 404, { ok: false, error: 'Ticket non trovato.' });
        return sendJson(res, 200, { ok: true, ticket: updated });
      }

      if (urlPath.startsWith('/api/hub/tickets/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/tickets/'.length));
        const ok = await deleteTicket(id, config);
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      if (urlPath === '/api/hub/calendario-pose' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const posatore = parsedUrl.searchParams.get('posatore') || '';
        const soloConfermate = parsedUrl.searchParams.get('confermate') === 'true';
        const merce = parsedUrl.searchParams.get('merce') || '';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 80;
        return sendJson(res, 200, getCalendarioPose({ query: q, posatore, soloConfermate, merce, limit }, user, config));
      }

      if (urlPath === '/api/hub/sync-live' && req.method === 'POST') {
        const out = await syncDirectGenesyAndGiobby(config);
        const mem = process.memoryUsage();
        console.log(`[sync-live] ok=${Boolean(out?.ok)} docs=${out?.giobbyDocsCount || 0} rss=${Math.round(mem.rss / 1048576)}MB heap=${Math.round(mem.heapUsed / 1048576)}MB`);
        if (out.ok) {
          setTimeout(() => enqueueMaintenance(async () => { try { await autoArchivePaidSaldi(config); } catch {} }), 3000);
        }
        return sendJson(res, out.ok ? 200 : 500, { ...out, auto_archived_saldi: 0 });
      }

      if (urlPath === '/api/hub/cruscotto-operativo' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const section = parsedUrl.searchParams.get('section') || 'regia_pose';
        const year = parsedUrl.searchParams.get('year') ?? '2026';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 250;
        return sendJson(res, 200, getCruscottoOperativo({ q, section, year, limit }, user, config));
      }

      if (urlPath === '/api/hub/cruscotto-operativo/export.xlsx' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const section = parsedUrl.searchParams.get('section') || 'regia_pose';
        const year = parsedUrl.searchParams.get('year') ?? '2026';
        const data = getCruscottoOperativo({ q, section, year, limit: 1000 }, user, config);
        if (section === 'regia_pose' || section === 'urgenze_pose') {
          const list = section === 'urgenze_pose' ? (data.urgenze_pose || []) : (data.regia_pose || []);
          const headers = ['Semaforo', 'Commessa', 'Cliente', 'Data Posa', 'Giorni alla Posa', 'Posatore', 'Magazzino', 'Da Ordinare', 'In Attesa', 'In Ritardo', 'Lav. Esterne', 'Manca Campione', 'Blocchi / Note'];
          const rows = list.map(x => [
            x.semaforo, x.commessa, x.cliente, x.data_posa || '-', x.days_to_posa ?? '-', x.posatore,
            x.magazzino_count, x.da_ordinare, x.in_attesa, x.in_ritardo, x.lavorazioni_esterne_open, x.manca_campione,
            [...(x.blocchi || []), x.nota_regia].filter(Boolean).join(' | ')
          ]);
          return sendXlsx(`regia_pose_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Regia Pose', headers, rows });
        }
        if (section === 'lavorazioni_esterne') {
          const headers = ['Commessa', 'Cliente', 'Data Posa', 'Origine', 'Lavorazione', 'Fornitore/Lavorante', 'Richiede Campione', 'Campione Inviato', 'Data Rientro Prevista', 'Stato', 'Nota'];
          const rows = (data.lavorazioni_esterne || []).map(x => [
            x.commessa, x.cliente, x.data_posa || '-', x.origine, x.descrizione, x.fornitore_lavorante,
            x.richiede_campione ? 'SI' : 'NO', x.campione_inviato ? 'SI' : 'NO', x.data_rientro_prevista || '-', x.stato, x.nota
          ]);
          return sendXlsx(`lavorazioni_esterne_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Lavorazioni', headers, rows });
        }
        if (section === 'of_ritardo') {
          const headers = ['OF N.', 'Data OF', 'Consegna Prevista', 'Giorni Ritardo', 'Fornitore', 'Riferimento', 'Importo (€)', 'Stato'];
          const rows = (data.of_ritardo || []).map(x => [x.doc_number, x.doc_date, x.expected_date, x.delay_days, x.fornitore, x.riferimento, x.importo, x.stato]);
          return sendXlsx(`cruscotto_of_ritardo_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'OF in Ritardo', headers, rows });
        }
        if (section === 'lavorazioni') {
          const headers = ['Commessa', 'Cliente', 'Agente', 'Scadenza', 'Lavorazione', 'Obbligatoria', 'Stato'];
          const rows = (data.lavorazioni_pending || []).map(x => [x.commessa, x.cliente, x.agente, x.deadline, x.lavorazione, x.obbligatoria ? 'SI' : 'NO', x.stato]);
          return sendXlsx(`cruscotto_lavorazioni_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Lavorazioni', headers, rows });
        }
        const headers = ['Commessa', 'Cliente', 'Agente', 'Scadenza', 'Codice', 'Descrizione', 'Qta', 'UM', 'Fornitore', 'Stato'];
        const rows = (data.da_ordinare || []).map(x => [x.commessa, x.cliente, x.agente, x.deadline, x.codice, x.descrizione, x.qty, x.um, x.fornitore, x.stato]);
        return sendXlsx(`cruscotto_da_ordinare_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Da Ordinare', headers, rows });
      }

      if (urlPath === '/api/hub/cruscotto-operativo/posa-override' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = saveRegiaPosaOverride(body.commessa_key, body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cruscotto-operativo/lavorazione' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = upsertRegiaLavorazione(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/hub/cruscotto-operativo/lavorazione/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/cruscotto-operativo/lavorazione/'.length));
        const out = deleteRegiaLavorazione(id, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/cruscotto-operativo/include' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = includeCommessaInRegia(body.query || body.commessa, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cruscotto-operativo/exclude-of' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = excludeOfFromCruscotto({ doc_number: body.doc_number, id: body.id }, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/cruscotto-operativo/material-override' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = saveRegiaMaterialOverride(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/giobby/em/parse-scan' && req.method === 'POST') {
        const body = await readJsonBody(req, 20 * 1024 * 1024);
        const out = await parseDdtOrInvoiceForEm(body, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/giobby/em/create' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = await createGiobbyGoodsReceipt(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/ciclo-commessa' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        return sendJson(res, 200, await getCicloCommessa({ query: q }, user, config));
      }

      if (urlPath === '/api/hub/ciclo-commessa/export.xlsx' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const data = await getCicloCommessa({ query: q }, user, config);
        if (!data.ok) return sendJson(res, 500, data);
        if (data.mode === 'list') {
          const headers = ['Codice', 'Cliente', 'Stato', 'Vendita (€)', 'Fatturato FTV (€)', 'Margine (€)'];
          const rows = (data.suggestions || []).map(c => [c.code, c.cliente, c.stato, c.totale_vendita, c.fatturato_ftv, c.margine_eur]);
          return sendXlsx('ciclo_commesse.xlsx', { sheetName: 'Commesse', headers, rows });
        }
        const headers = ['Fase', 'Titolo Fase', 'Fonte', 'Stato', 'Voce / Documento', 'Data', 'Importo (€)', 'Dettaglio'];
        const rows = [];
        for (const st of (data.stages || [])) {
          if (!st.items || st.items.length === 0) {
            rows.push([st.step, st.title, st.source, st.status, st.summary, '', '', '']);
          } else {
            for (const it of st.items) {
              rows.push([st.step, st.title, st.source, st.status, it.label, it.date || '', it.amount || 0, it.status || '']);
            }
          }
        }
        const safeCode = String(data.header?.commessa || 'commessa').replace(/[^a-zA-Z0-9_-]/g, '_');
        return sendXlsx(`ciclo_${safeCode}.xlsx`, { sheetName: 'Ciclo Commessa', headers, rows });
      }

      if (urlPath === '/api/hub/magazzino-listini' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const filter = parsedUrl.searchParams.get('filter') || 'all';
        const category = parsedUrl.searchParams.get('category') || '';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const storage = parsedUrl.searchParams.get('storage') || 'G26,CCIW';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 500;
        return sendJson(res, 200, await getMagazzinoListiniOverview({ q, filter, category, supplier, storage, limit }, user, config));
      }

      if (urlPath === '/api/hub/magazzino-listini/export.xlsx' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const filter = parsedUrl.searchParams.get('filter') || 'all';
        const category = parsedUrl.searchParams.get('category') || '';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const storage = parsedUrl.searchParams.get('storage') || 'G26,CCIW';
        const pricelist = parsedUrl.searchParams.get('pricelist') || 'acquisto';
        const data = await getMagazzinoListiniOverview({ q, filter, category, supplier, storage, limit: 1000 }, user, config);
        if (!data.ok) return sendJson(res, 500, data);

        if (pricelist === 'posatori' || pricelist === 'privati') {
          const markup = pricelist === 'posatori' ? 1.30 : 1.60;
          const label = pricelist === 'posatori' ? 'Posatori (+30%)' : 'Privati (+60%)';
          const headers = ['Codice', 'Prodotto', 'Categoria', 'Fornitore', 'UM', 'Giacenza G26', 'Prezzo Acquisto (€)', `Listino ${label} (€)`, 'Margine (€)'];
          const rows = (data.items || []).map(it => {
            const base = it.prezzo_conciliato > 0 ? it.prezzo_conciliato : it.prezzo_giobby;
            const listPrice = base > 0 ? Math.round(base * markup * 100) / 100 : 0;
            const margin = base > 0 ? Math.round((listPrice - base) * 100) / 100 : 0;
            return [it.codice, it.descrizione, it.categoria, it.fornitore, it.um, it.giacenza_giobby, base, listPrice, margin];
          });
          return sendXlsx(`listino_${pricelist}_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: `Listino ${pricelist}`, headers, rows });
        }

        const headers = ['Codice', 'Prodotto', 'Categoria', 'Fornitore', 'Magazzini', 'UM', 'Giacenza Giobby', 'Prezzo Giobby (€)', 'Prezzo Conciliato (€)', 'Diff. Prezzo (€)', 'Diff. %', 'Valore Stimato (€)', 'Stato'];
        const rows = (data.items || []).map(it => [
          it.codice, it.descrizione, it.categoria, it.fornitore, it.magazzini, it.um,
          it.giacenza_giobby,
          it.prezzo_giobby, it.prezzo_conciliato, it.diff_prezzo, it.diff_prezzo_pct,
          it.valore_stimato, it.stato_prezzo
        ]);
        return sendXlsx(`magazzino_listini_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Magazzino Listini', headers, rows });
      }

      if (urlPath === '/api/hub/magazzino-listini/concilia' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = await saveConciliazionePrezzo(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/ddt-aliases' && req.method === 'GET') {
        return sendJson(res, 200, listUnmappedActiveDdtRows(user, config));
      }

      if (urlPath === '/api/hub/ddt-aliases' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const alias = saveDdtProductAlias(body, user, config);
        resetPurchasePriceCache();
        return sendJson(res, 200, { ok: true, alias });
      }

      if (urlPath.startsWith('/api/hub/ddt-aliases/') && req.method === 'DELETE') {
        const key = decodeURIComponent(urlPath.slice('/api/hub/ddt-aliases/'.length));
        const deleted = deleteDdtProductAlias(key, config);
        resetPurchasePriceCache();
        return sendJson(res, 200, { ok: true, deleted });
      }

      if (urlPath === '/api/hub/magazzino-listini/sync-cloud' && req.method === 'POST') {
        if (user.role !== 'ADMIN') {
          return sendJson(res, 403, { ok: false, error: 'Solo Admin può pubblicare il Listino Unico.' });
        }
        const out = await publishListinoUnicoToSupabase(config);
        return sendJson(res, out.ok ? 200 : 500, out);
      }

      if (urlPath === '/api/hub/magazzino-listini/sync-giobby' && req.method === 'POST') {
        if (user.role !== 'ADMIN') {
          return sendJson(res, 403, { ok: false, error: 'Solo Admin può aggiornare i prezzi su Giobby.' });
        }
        const body = await readJsonBody(req).catch(() => ({}));
        const out = await syncListinoToGiobby(body || {}, user, config);
        return sendJson(res, out.ok ? 200 : 500, out);
      }

      if (urlPath === '/api/hub/inventario-bilancio' && req.method === 'GET') {
        const storage = parsedUrl.searchParams.get('storage') || 'all';
        const query = parsedUrl.searchParams.get('q') || '';
        const sede = parsedUrl.searchParams.get('sede') || 'romagna';
        const onlyNoPrice = parsedUrl.searchParams.get('onlyNoPrice') === 'true';
        const includeExcluded = parsedUrl.searchParams.get('includeExcluded') === 'true';
        const onlyPossibleOut = parsedUrl.searchParams.get('onlyPossibleOut') === 'true';
        const refresh = parsedUrl.searchParams.get('refresh') === 'true';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 1000;
        const inv = await getGiobbyBilancioInventario({ storage, query, sede, onlyNoPrice, includeExcluded, refresh, limit }, user, config);
        if (inv.ok && Array.isArray(inv.items)) {
          const annotated = annotatePossibleOutItems(inv.items, config, { forceRefresh: refresh });
          inv.summary = { ...(inv.summary || {}), possibili_usciti: annotated.count };
          inv.items = onlyPossibleOut
            ? annotated.items.filter(x => Boolean(x.possibile_uscito))
            : annotated.items;
        }
        return sendJson(res, 200, inv);
      }

      if (urlPath === '/api/hub/inventario-bilancio/rettifica' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = saveInventarioRettifica(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/hub/inventario-bilancio/rettifica/') && req.method === 'DELETE') {
        const key = decodeURIComponent(urlPath.slice('/api/hub/inventario-bilancio/rettifica/'.length));
        const out = deleteInventarioRettifica(key, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/inventario-bilancio/export.csv' && req.method === 'GET') {
        const storage = parsedUrl.searchParams.get('storage') || 'all';
        const query = parsedUrl.searchParams.get('q') || '';
        const sede = parsedUrl.searchParams.get('sede') || 'romagna';
        const onlyNoPrice = parsedUrl.searchParams.get('onlyNoPrice') === 'true';
        const data = await getGiobbyBilancioInventario({ storage, query, sede, onlyNoPrice, limit: 2000 }, user, config);
        if (!data.ok) return sendJson(res, 500, data);
        const csvRows = [
          ['Magazzino Cod.', 'Magazzino', 'Codice Articolo', 'Descrizione', 'Categoria', 'Fornitore', 'UM', 'Giacenza', 'Disponibile', 'Impegnata', 'Prezzo Unit. (€)', 'Valore Totale (€)', 'Fonte Prezzo']
        ];
        for (const it of (data.items || [])) {
          csvRows.push([
            it.magazzino_cod,
            it.magazzino,
            it.codice,
            it.descrizione,
            it.categoria,
            it.fornitore,
            it.um,
            it.giacenza,
            it.disponibile,
            it.impegnata,
            it.prezzo_unitario,
            it.valore_totale,
            it.fonte_prezzo
          ]);
        }
        return sendCsv('inventario_bilancio_g26_mb.csv', csvRows);
      }

      if (urlPath === '/api/hub/inventario-bilancio/export.xlsx' && req.method === 'GET') {
        const storage = parsedUrl.searchParams.get('storage') || 'all';
        const query = parsedUrl.searchParams.get('q') || '';
        const sede = parsedUrl.searchParams.get('sede') || 'romagna';
        const onlyNoPrice = parsedUrl.searchParams.get('onlyNoPrice') === 'true';
        const data = await getGiobbyBilancioInventario({ storage, query, sede, onlyNoPrice, limit: 2000 }, user, config);
        if (!data.ok) return sendJson(res, 500, data);
        const headers = ['Magazzino Cod.', 'Magazzino', 'Codice Articolo', 'Descrizione', 'Categoria', 'Fornitore', 'UM', 'Giacenza', 'Disponibile', 'Impegnata', 'Prezzo Unit. (€)', 'Valore Totale (€)', 'Fonte Prezzo'];
        const rows = (data.items || []).map(it => [
          it.magazzino_cod, it.magazzino, it.codice, it.descrizione, it.categoria, it.fornitore, it.um,
          it.giacenza, it.disponibile, it.impegnata, it.prezzo_unitario, it.valore_totale, it.fonte_prezzo
        ]);
        return sendXlsx('inventario_bilancio_g26_mb.xlsx', { sheetName: 'Inventario Bilancio', headers, rows });
      }

      if (urlPath === '/api/hub/storico-ai' && req.method === 'GET') {
        const items = getStoricoAiList(config);
        return sendJson(res, 200, { ok: true, total: items.length, items });
      }

      if (urlPath === '/api/hub/magazzino-commesse' && req.method === 'GET') {
        const sede = parsedUrl.searchParams.get('sede') || '';
        const query = parsedUrl.searchParams.get('q') || '';
        const months = Number(parsedUrl.searchParams.get('months')) || 12;
        return sendJson(res, 200, await getCommesseInMagazzinoReali({ sede, query, months }, user, config));
      }

      if (urlPath === '/api/hub/magazzino-commesse/export.xlsx' && req.method === 'GET') {
        const sede = parsedUrl.searchParams.get('sede') || '';
        const r = await getCommesseInMagazzinoReali({ sede }, user, config);
        const j = (docs = []) => docs.map(d => d.number).join(', ');
        const headers = ['Sezione', 'Commessa', 'Cliente / Voce foglio', 'Agente', 'Sede', 'OF', 'EM', 'DDT', 'Ultima EM', 'Consegna', 'Motivo', 'Verifica'];
        const rows = [
          ...(r.commesse || []).map(x => ['In magazzino', x.commessa, x.voce_verifica || x.cliente, x.agente, x.sede, j(x.of_docs), j(x.em_docs), j(x.ddt_docs), x.ultima_em, x.consegna, x.motivo, x.verifica]),
          ...(r.non_trovate || []).map(x => ['Da verificare (non sul foglio)', x.commessa, x.cliente, x.agente, x.sede, j(x.of_docs), j(x.em_docs), j(x.ddt_docs), x.ultima_em, x.consegna, x.motivo, x.verifica]),
          ...(r.materiali || []).map(m => ['Materiale / scorta', m.codici, m.voce, '', '', '', '', '', '', '', m.note, m.tipo]),
          ...(r.battiscopa || []).map(b => ['Battiscopa da verificare', b.commessa, b.riferimento, b.fornitore_cliente, '', b.tipo === 'OF' ? b.numero : '', b.tipo === 'EM' ? b.numero : '', b.tipo === 'DDT' ? b.numero : '', b.data, '', b.stato, ''])
        ];
        return sendXlsx(`commesse_in_magazzino_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheetName: 'Commesse in magazzino', headers, rows });
      }

      if (urlPath === '/api/hub/magazzino-verifica' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, ...getVerificheMagazzino(config) });
      }

      if (urlPath === '/api/hub/magazzino-verifica' && req.method === 'POST') {
        if (user.role !== 'ADMIN') return sendJson(res, 403, { ok: false, error: 'Solo Admin.' });
        const body = await readJsonBody(req);
        return sendJson(res, 200, saveVerificaMagazzino(body, user, config));
      }

      if (urlPath === '/api/hub/magazzino-verifica/override' && req.method === 'POST') {
        if (user.role !== 'ADMIN') return sendJson(res, 403, { ok: false, error: 'Solo Admin.' });
        const body = await readJsonBody(req);
        return sendJson(res, 200, setOverrideMagazzino(body.code, body.stato, body.note || '', user, config));
      }

      if (urlPath === '/api/hub/verifica-battiscopa' && req.method === 'GET') {
        const minYear = parsedUrl.searchParams.get('min_year') || '2025';
        const query = parsedUrl.searchParams.get('q') || '';
        const out = await verifyBattiscopaSpadaGardiniAsync({ minYear, query }, user, config);
        return sendJson(res, 200, out);
      }

      if (urlPath === '/api/hub/verifica-battiscopa/export.xlsx' && req.method === 'GET') {
        const minYear = parsedUrl.searchParams.get('min_year') || '2025';
        const query = parsedUrl.searchParams.get('q') || '';
        const out = await verifyBattiscopaSpadaGardiniAsync({ minYear, query }, user, config);
        const sheets = buildVerificaBattiscopaExcelSheets(out, user);
        return sendXlsx(`verifica_battiscopa_spada_gardini_${new Date().toISOString().slice(0, 10)}.xlsx`, { sheets });
      }

      if (urlPath === '/api/hub/storico-ai/elenchi' && req.method === 'GET') {
        const query = parsedUrl.searchParams.get('q') || '';
        const section = parsedUrl.searchParams.get('section') || 'all';
        const resTre = await getStoricoTreElenchiAsync({ query, section }, user, config);
        const { keySets, ...publicPayload } = resTre;
        return sendJson(res, 200, publicPayload);
      }

      if (urlPath === '/api/hub/storico-ai/elenchi/export.xlsx' && req.method === 'GET') {
        const query = parsedUrl.searchParams.get('q') || '';
        const section = (parsedUrl.searchParams.get('section') || 'all').toLowerCase().trim();
        const resTre = await getStoricoTreElenchiAsync({ query, section: 'all' }, user, config);
        const todayStr = new Date().toISOString().slice(0, 10);
        if (section === 'amministrazione') {
          const headers = ['Commessa', 'Cliente', 'Agente', 'Sede', 'Codice Saldo', 'FTV Saldo', 'Data FTV', 'Importo (€)', 'Condizione'];
          const rows = (resTre.amministrazione || []).map(r => [
            r.commessa, r.cliente, r.agente, r.sede, r.saldo_code, r.ftv_number, r.ftv_date, r.ftv_amount, r.condizione
          ]);
          return sendXlsx(`storico_amministrazione_${todayStr}.xlsx`, { sheetName: 'Storico Amministrazione', headers, rows });
        }
        if (section === 'magazzino') {
          const headers = ['Commessa', 'Cliente', 'Agente', 'Sede', 'OF', 'EM', 'DDT Uscita', 'Ultimo DDT', 'Condizione'];
          const rows = (resTre.magazzino || []).map(r => [
            r.commessa, r.cliente, r.agente, r.sede,
            r.of_docs.map(d => d.number).join(', '),
            r.em_docs.map(d => d.number).join(', '),
            r.ddt_docs.map(d => d.number).join(', '),
            r.ultimo_ddt, r.condizione
          ]);
          return sendXlsx(`storico_magazzino_${todayStr}.xlsx`, { sheetName: 'Storico Magazzino', headers, rows });
        }
        if (section === 'cantiere') {
          const headers = ['Commessa', 'Cliente', 'Indirizzo', 'Posatore', 'Agente', 'Sede', 'Data Riferimento', 'Stato Cantiere', 'Condizione'];
          const rows = (resTre.cantiere || []).map(r => [
            r.commessa, r.cliente, r.indirizzo, r.posatore, r.agente, r.sede, r.data_fine, r.stato_cantiere, r.condizione
          ]);
          return sendXlsx(`storico_cantiere_${todayStr}.xlsx`, { sheetName: 'Storico Cantiere', headers, rows });
        }
        const headers = ['Elenco Storico', 'Commessa', 'Cliente', 'Agente', 'Sede', 'Dettaglio / Documenti', 'Data', 'Importo (€)', 'Condizione'];
        const rows = [
          ...(resTre.amministrazione || []).map(r => [
            'Storico Amministrazione', r.commessa, r.cliente, r.agente, r.sede, `${r.saldo_code} · FTV ${r.ftv_number}`, r.ftv_date, r.ftv_amount, r.condizione
          ]),
          ...(resTre.magazzino || []).map(r => [
            'Storico Magazzino', r.commessa, r.cliente, r.agente, r.sede,
            `OF: ${r.of_docs.map(d => d.number).join(', ')} | EM: ${r.em_docs.map(d => d.number).join(', ')} | DDT: ${r.ddt_docs.map(d => d.number).join(', ')}`,
            r.ultimo_ddt, '', r.condizione
          ]),
          ...(resTre.cantiere || []).map(r => [
            'Storico Cantiere', r.commessa, r.cliente, r.agente, r.sede, `${r.indirizzo} · Posatore: ${r.posatore} (${r.stato_cantiere})`, r.data_fine, '', r.condizione
          ])
        ];
        return sendXlsx(`storico_3_elenchi_${todayStr}.xlsx`, { sheetName: 'Storico 3 Elenchi', headers, rows });
      }

      if (urlPath === '/api/hub/storico-ai/preview' && req.method === 'GET') {
        try { autoArchivePaidSaldi(config); } catch {}
        const fromYear = Number(parsedUrl.searchParams.get('fromYear')) || 2025;
        const toYear = Number(parsedUrl.searchParams.get('toYear')) || 2026;
        const query = parsedUrl.searchParams.get('q') || '';
        const onlyEligible = parsedUrl.searchParams.get('onlyEligible') === 'true';
        const billingFilter = parsedUrl.searchParams.get('filter') || '';
        const m = await computeMarginalitaAndCashflowAsync({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, user, config);
        const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear, toYear, query, onlyEligible, billingFilter }, config);
        return sendJson(res, 200, scan);
      }

      if (urlPath === '/api/hub/storico-ai/export.csv' && req.method === 'GET') {
        const fromYear = Number(parsedUrl.searchParams.get('fromYear')) || 2025;
        const toYear = Number(parsedUrl.searchParams.get('toYear')) || 2026;
        const query = parsedUrl.searchParams.get('q') || '';
        const billingFilter = parsedUrl.searchParams.get('filter') || '';
        const m = await computeMarginalitaAndCashflowAsync({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, user, config);
        const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear, toYear, query, billingFilter }, config);
        if (!scan.ok) return sendJson(res, 500, scan);
        const csvRows = [
          ['Commessa', 'Cliente', 'Anno', 'Lavoro', '1° Acconto', '2° Acconto', 'Saldo', 'Altre FTV', 'Fatturato (€)', 'Incassato (€)', 'Da Incassare (€)', 'Stato']
        ];
        for (const r of (scan.rows || [])) {
          const altreStr = (r.altre_ftv_items || [])
            .map(x => `FTV ${x.doc_number || '?'} (${x.doc_date || '-'}) €${Number(x.amount || 0).toFixed(2)} [${x.pay_label}]`)
            .join('; ') || '-';
          csvRows.push([
            r.commessa,
            r.cliente,
            r.anno,
            r.tipo_lavoro,
            r.acconto_1,
            r.acconto_2,
            r.saldo,
            altreStr,
            r.totale_fatturato,
            r.totale_incassato,
            r.totale_da_incassare,
            r.stato_chiusura
          ]);
        }
        return sendCsv('fatturazione_storico_ai_2025_2026.csv', csvRows);
      }

      if (urlPath === '/api/hub/storico-ai/export.xlsx' && req.method === 'GET') {
        const fromYear = Number(parsedUrl.searchParams.get('fromYear')) || 2025;
        const toYear = Number(parsedUrl.searchParams.get('toYear')) || 2026;
        const query = parsedUrl.searchParams.get('q') || '';
        const billingFilter = parsedUrl.searchParams.get('filter') || '';
        const m = await computeMarginalitaAndCashflowAsync({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, user, config);
        const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear, toYear, query, billingFilter }, config);
        if (!scan.ok) return sendJson(res, 500, scan);
        const headers = ['Commessa', 'Cliente', 'Anno', 'Lavoro', '1° Acconto', '2° Acconto', 'Saldo', 'Altre FTV', 'Fatturato (€)', 'Incassato (€)', 'Da Incassare (€)', 'Stato'];
        const rows = (scan.rows || []).map(r => {
          const altreStr = (r.altre_ftv_items || [])
            .map(x => `FTV ${x.doc_number || '?'} (${x.doc_date || '-'}) €${Number(x.amount || 0).toFixed(2)} [${x.pay_label}]`)
            .join('; ') || '-';
          return [
            r.commessa, r.cliente, r.anno, r.tipo_lavoro,
            r.acconto_1, r.acconto_2, r.saldo, altreStr,
            r.totale_fatturato, r.totale_incassato, r.totale_da_incassare, r.stato_chiusura
          ];
        });
        return sendXlsx('fatturazione_storico_ai_2025_2026.xlsx', { sheetName: 'Fatturazione', headers, rows });
      }

      if (urlPath === '/api/hub/export-table.xlsx' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const headers = Array.isArray(body.headers) ? body.headers : [];
        const rows = Array.isArray(body.rows) ? body.rows : [];
        const sheetName = String(body.sheetName || 'Estrazione AI');
        const filename = String(body.filename || 'stampa_hub_ai.xlsx').replace(/[^a-zA-Z0-9._-]/g, '_');
        return sendXlsx(filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`, { sheetName, headers, rows });
      }

      if (urlPath === '/api/hub/storico-ai/confirm' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const fromYear = Number(body.fromYear) || 2025;
        const toYear = Number(body.toYear) || 2026;
        const keys = Array.isArray(body.commessa_keys) ? body.commessa_keys : [];
        const m = await computeMarginalitaAndCashflowAsync({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, user, config);
        const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear, toYear, onlyEligible: true }, config);
        if (!scan.ok) return sendJson(res, 500, scan);
        const filterSet = keys.length > 0 ? new Set(keys.map(k => String(k || '').toLowerCase().trim())) : null;
        const toArchive = filterSet
          ? scan.eligible_items.filter(x => filterSet.has(x.commessa_key) || filterSet.has(String(x.quote_code || '').toLowerCase()))
          : scan.eligible_items;
        const archivedRes = archiveToStoricoAi(toArchive, user, config);
        const presencesByItem = [];
        for (const item of (archivedRes.added || [])) {
          const p = findCommessaPresences({
            quote_code: item.quote_code,
            commessa_id: item.commessa_key,
            client_name: item.cliente
          }, config);
          if (p.length > 0) {
            presencesByItem.push({ commessa: item.quote_code || item.commessa_key, presences: p });
          }
        }
        return sendJson(res, 200, { ...archivedRes, presences_by_item: presencesByItem });
      }

      if (urlPath.startsWith('/api/hub/storico-ai/') && req.method === 'DELETE') {
        const key = decodeURIComponent(urlPath.slice('/api/hub/storico-ai/'.length));
        const out = removeFromStoricoAi(key, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/bilancio-commesse' && req.method === 'GET') {
        const cutoffDate = parsedUrl.searchParams.get('cutoffDate') || '';
        const year = parsedUrl.searchParams.get('year') || '';
        const query = parsedUrl.searchParams.get('q') || '';
        const voce = parsedUrl.searchParams.get('voce') || '';
        const onlyAnomalies = parsedUrl.searchParams.get('onlyAnomalies') === 'true';
        const onlyNoSaldo = parsedUrl.searchParams.get('onlyNoSaldo') === 'true';
        const onlyFtaNoSaldo = parsedUrl.searchParams.get('onlyFtaNoSaldo') === 'true';
        return sendJson(
          res,
          200,
          await getBilancioCompetenzaAsync({ cutoffDate, year, query, voce, onlyAnomalies, onlyNoSaldo, onlyFtaNoSaldo }, user, config)
        );
      }

      if (urlPath === '/api/hub/bilancio-commesse/export.xlsx' && req.method === 'GET') {
        const cutoffDate = parsedUrl.searchParams.get('cutoffDate') || '';
        const year = parsedUrl.searchParams.get('year') || '';
        const query = parsedUrl.searchParams.get('q') || '';
        const voce = parsedUrl.searchParams.get('voce') || '';
        const onlyAnomalies = parsedUrl.searchParams.get('onlyAnomalies') === 'true';
        const onlyNoSaldo = parsedUrl.searchParams.get('onlyNoSaldo') === 'true';
        const onlyFtaNoSaldo = parsedUrl.searchParams.get('onlyFtaNoSaldo') === 'true';
        const data = await getBilancioCompetenzaAsync({ cutoffDate, year, query, voce, onlyAnomalies, onlyNoSaldo, onlyFtaNoSaldo }, user, config);
        if (!data.ok) return sendJson(res, 500, data);

        const headers = [
          'Commessa', 'Cliente', 'Fornitore', 'Agente', 'Stato Operativo', 'Storico AI',
          'Voce Bilancio', 'Valore Bilancio (€)', 'Acconti da Clienti (€)', 'Fatt. da Ricevere Posa (€)',
          'Ricavo Previsto (€)', 'Costi Materiali (€)', 'Costi Posa (€)', 'Costi Totali (€)',
          'Fatturato Cliente (€)', 'Incassato (€)', 'Fatture Acquisto (FTA / Link Giobby)', 'Ordini Fornitore (OF)',
          'Anomalie', 'Dettaglio FTV', 'Note Bilancio'
        ];
        const rows = (data.rows || []).map(r => [
          r.codice, r.cliente, r.fornitore || '-', r.agente, r.stato_operativo, r.in_storico_ai ? 'SI' : 'NO',
          r.voce_label, r.valore_bilancio, r.acconti_da_clienti, r.costo_posa_atteso,
          r.ricavo_previsto, r.costi_materiali, r.costi_posa, r.costi_totali,
          r.fatturato_cliente, r.incassato_cliente,
          (r.fatture_acquisto || []).map(f => `FTA ${f.numero} (${f.data ? f.data.replace(/^(\d{4})-(\d{2})-(\d{2}).*/, '$3/$2/$1') : '-'}) € ${f.totale.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${f.giobby_url || ''}`).join(' | ') || '-',
          (r.ordini_fornitore || []).map(o => `OF ${o.numero} (${o.data ? o.data.replace(/^(\d{4})-(\d{2})-(\d{2}).*/, '$3/$2/$1') : '-'}) € ${o.totale.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${o.giobby_url || ''}`).join(' | ') || '-',
          (r.anomalie || []).join(', '), r.ftv_dettaglio, r.override?.nota || ''
        ]);
        const safeCut = String(data.summary?.cutoff_date || 'oggi').replace(/[^0-9-]/g, '');
        return sendXlsx(`bilancio_competenza_${safeCut}.xlsx`, { sheetName: 'Bilancio Commesse', headers, rows });
      }

      if (urlPath === '/api/hub/bilancio-commesse/sync-fta' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const maxDocs = Math.min(Math.max(Number(body.maxDocs) || 500, 50), 1500);
        const out = await syncGiobbyFtaRowRefs({ sede: 'romagna', maxDocs, force: Boolean(body.force) }, config);
        return sendJson(res, 200, out);
      }

      if (urlPath === '/api/hub/bilancio-commesse/override' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = saveBilancioOverride(body.commessa_key, body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/hub/bilancio-commesse/override/') && req.method === 'DELETE') {
        const key = decodeURIComponent(urlPath.slice('/api/hub/bilancio-commesse/override/'.length));
        const out = deleteBilancioOverride(key, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/bilancio-commesse/anticipi' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = addAnticipoFornitore(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/hub/bilancio-commesse/anticipi/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/bilancio-commesse/anticipi/'.length));
        const out = deleteAnticipoFornitore(id, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze' && req.method === 'GET') {
        const cutoffDate = parsedUrl.searchParams.get('cutoffDate') || '';
        const section = parsedUrl.searchParams.get('section') || 'all';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const onlyUnvalued = parsedUrl.searchParams.get('onlyUnvalued') === 'true';
        const onlyValued = parsedUrl.searchParams.get('onlyValued') === 'true';
        const query = parsedUrl.searchParams.get('q') || '';
        const refresh = parsedUrl.searchParams.get('refresh') === 'true';
        const out = await getCommercialistaRimanenze(
          { cutoffDate, section, supplier, onlyUnvalued, onlyValued, query, refresh },
          user,
          config
        );
        return sendJson(res, out.ok ? 200 : 500, out);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze/valore' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = saveCommercialistaCommessaValue(body.item_key, body.valore_eur, body.nota, user, config, body.doc_url || '');
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze/sposta-storico' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = moveCommercialistaCommessaToStorico(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze/sposta-storico-batch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = moveCommercialistaBatchToStorico(body.items || [], user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze/cerca-valore' && req.method === 'GET') {
        const codice = parsedUrl.searchParams.get('codice') || '';
        const cliente = parsedUrl.searchParams.get('cliente') || '';
        const fornitore = parsedUrl.searchParams.get('fornitore') || '';
        const ofNumero = parsedUrl.searchParams.get('ofNumero') || '';
        const query = parsedUrl.searchParams.get('q') || '';
        const live = parsedUrl.searchParams.get('live') === 'true';
        const out = await searchCommercialistaValutazione({ codice, cliente, fornitore, ofNumero, query, live }, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze/drive-file' && req.method === 'GET') {
        const corsHeaders = req.headers.origin
          ? { 'Access-Control-Allow-Origin': req.headers.origin, 'Access-Control-Allow-Private-Network': 'true' }
          : {};
        if (user.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { ok: false, code: 'FORBIDDEN', error: 'Solo Admin può accedere ai documenti Drive tramite AI.' },
            corsHeaders
          );
        }
        const idxPath = path.join(DATA_DIR, 'drive_client_invoices_index.json');
        const resolved = resolveDriveClientFile(
          {
            year: parsedUrl.searchParams.get('year') || '',
            folder: parsedUrl.searchParams.get('folder') || '',
            name: parsedUrl.searchParams.get('name') || ''
          },
          idxPath,
          config
        );
        if (!resolved.ok) {
          return sendJson(
            res,
            resolved.status || 404,
            {
              ok: false,
              code: resolved.code,
              error: resolved.error,
              drive_folder_id: resolved.drive_folder_id
            },
            corsHeaders
          );
        }
        res.writeHead(200, {
          ...corsHeaders,
          'Content-Type': resolved.mime,
          'Content-Disposition': `inline; filename="${resolved.filename.replace(/"/g, '')}"`
        });
        return fs.createReadStream(resolved.targetPath).pipe(res);
      }

      if (urlPath === '/api/hub/commercialista-rimanenze/export.xlsx' && req.method === 'GET') {
        const cutoffDate = parsedUrl.searchParams.get('cutoffDate') || '';
        const section = parsedUrl.searchParams.get('section') || 'all';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const onlyUnvalued = parsedUrl.searchParams.get('onlyUnvalued') === 'true';
        const onlyValued = parsedUrl.searchParams.get('onlyValued') === 'true';
        const query = parsedUrl.searchParams.get('q') || '';
        const data = await getCommercialistaRimanenze(
          { cutoffDate, section, supplier, onlyUnvalued, onlyValued, query, refresh: false },
          user,
          config
        );
        if (!data.ok) return sendJson(res, 500, data);

        const headers = [
          'Sezione', 'Codice / Commessa', 'Cliente / Descrizione Articolo', 'Fornitore', 'Agente',
          'UM', 'Quantità', 'Prezzo Unit. (€)', 'Valore Totale (€)',
          'OF / Link Giobby', 'Fatture Acquisto (FTA / Link Giobby)', 'Fonte Valorizzazione', 'Stato', 'Dettaglio Documenti / Categoria', 'Note'
        ];
        const rows = (data.rows || []).map(r => [
          r.section_label, r.codice, r.descrizione, r.fornitore, r.agente,
          r.um, r.quantita, r.prezzo_unitario, r.valore_totale,
          r.of_link ? `OF ${r.of_link.numero} (${r.of_link.data || '-'}) ${r.of_link.giobby_url || ''}` : '-',
          (r.fta_links || []).map(f => `FTA ${f.numero} (${f.data ? f.data.replace(/^(\d{4})-(\d{2})-(\d{2}).*/, '$3/$2/$1') : '-'}) € ${Number(f.totale || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${f.giobby_url || ''}`).join(' | ') || '-',
          r.fonte_valore, r.senza_valore ? 'DA VALORIZZARE' : 'VALORIZZATA', r.dettaglio_doc, r.nota || ''
        ]);
        const totFiltered = (data.rows || []).reduce((s, r) => s + (Number(r.valore_totale) || 0), 0);
        rows.push([
          'TOTALE GENERALE', '', `${rows.length} voci`, '', '',
          '', '', '', Math.round(totFiltered * 100) / 100,
          '', '', '', '', '', ''
        ]);
        const safeCut = String(data.summary?.cutoff_date || 'oggi').replace(/[^0-9-]/g, '');
        return sendXlsx(`rimanenze_commercialista_${safeCut}.xlsx`, { sheetName: 'Rimanenze Commercialista', headers, rows });
      }

      if (urlPath === '/api/hub/rimanenze-resi' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const categoria = parsedUrl.searchParams.get('categoria') || 'all';
        const stato = parsedUrl.searchParams.get('stato') || 'all';
        const magazzino = parsedUrl.searchParams.get('magazzino') || 'all';
        return sendJson(res, 200, listRimanenzeResi({ q, categoria, stato, magazzino }, config));
      }

      if (urlPath === '/api/hub/rimanenze-resi/sources' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const limit = Number(parsedUrl.searchParams.get('limit')) || 30;
        return sendJson(res, 200, searchSourcesForArchivio({ q, limit }, user, config));
      }

      if (urlPath === '/api/hub/rimanenze-resi/export.csv' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const categoria = parsedUrl.searchParams.get('categoria') || 'all';
        const stato = parsedUrl.searchParams.get('stato') || 'all';
        const magazzino = parsedUrl.searchParams.get('magazzino') || 'all';
        const data = listRimanenzeResi({ q, categoria, stato, magazzino }, config);
        const csvRows = [
          ['ID', 'Categoria', 'Stato', 'Codice Lotto', 'Partita', 'Descrizione', 'Quantità', 'UM', 'Valore Unit. (€)', 'Valore Totale (€)', 'Magazzino', 'Ubicazione', 'Cliente Origine', 'Commessa Origine', 'Commessa Destinazione', 'Fornitore', 'Motivo Reso', 'Note', 'Aggiornato il']
        ];
        for (const it of (data.items || [])) {
          csvRows.push([
            it.id, it.categoria, it.stato, it.codice_lotto, it.partita, it.descrizione,
            it.quantita, it.um, it.valore_unitario, it.valore_totale, it.magazzino, it.ubicazione,
            it.cliente_origine, it.commessa_origine, it.commessa_destinazione, it.fornitore, it.motivo_reso, it.note,
            it.updated_at || it.created_at || ''
          ]);
        }
        return sendCsv('archivio_rimanenze_resi.csv', csvRows);
      }

      if (urlPath === '/api/hub/rimanenze-resi/export.xlsx' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const categoria = parsedUrl.searchParams.get('categoria') || 'all';
        const stato = parsedUrl.searchParams.get('stato') || 'all';
        const magazzino = parsedUrl.searchParams.get('magazzino') || 'all';
        const data = listRimanenzeResi({ q, categoria, stato, magazzino }, config);
        const headers = ['ID', 'Categoria', 'Stato', 'Codice Lotto', 'Partita', 'Descrizione', 'Quantità', 'UM', 'Valore Unit. (€)', 'Valore Totale (€)', 'Magazzino', 'Ubicazione', 'Cliente Origine', 'Commessa Origine', 'Commessa Destinazione', 'Fornitore', 'Motivo Reso', 'Note'];
        const rows = (data.items || []).map(it => [
          it.id, it.categoria, it.stato, it.codice_lotto, it.partita, it.descrizione,
          it.quantita, it.um, it.valore_unitario, it.valore_totale, it.magazzino, it.ubicazione,
          it.cliente_origine, it.commessa_origine, it.commessa_destinazione, it.fornitore, it.motivo_reso, it.note
        ]);
        return sendXlsx('archivio_rimanenze_resi.xlsx', { sheetName: 'Rimanenze e Resi', headers, rows });
      }

      if (urlPath === '/api/hub/rimanenze-resi/import-3112' && req.method === 'POST') {
        const out = importRimanenze3112(user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath === '/api/hub/commessa/move-to-storico' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const quoteCode = String(body.quote_code || body.commessa || '').trim();
        const commessaId = String(body.id || body.commessa_key || quoteCode).trim();
        const clientName = String(body.client_name || body.cliente || '').trim();
        if (!quoteCode && !commessaId) {
          return sendJson(res, 400, { ok: false, error: 'Codice o ID commessa mancante.' });
        }
        const archived = archiveToStoricoAi([{
          commessa_key: quoteCode || commessaId,
          quote_code: quoteCode || commessaId,
          cliente: clientName,
          zona: String(body.zona || body.sede || '').trim(),
          tipo_lavoro: String(body.tipo_lavoro || '').trim(),
          saldo_code: String(body.saldo_code || '').trim(),
          ftv_number: String(body.ftv_number || '').trim(),
          ftv_date: String(body.ftv_date || '').trim(),
          ftv_amount: Number(body.ftv_amount) || 0,
          doc_status: String(body.doc_status || 'ARCHIVED_MANUAL').trim(),
          ...(body.storico_scope ? { storico_scope: String(body.storico_scope).trim() } : {})
        }], user, config);
        const presences = findCommessaPresences({ quote_code: quoteCode, commessa_id: commessaId, client_name: clientName }, config);
        return sendJson(res, 200, {
          ok: true,
          archived_count: archived.added?.length || 0,
          presences
        });
      }

      if (urlPath === '/api/hub/commessa/fix-giobby-doc-code' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const commessaCode = String(body.commessa_code || '').toUpperCase().trim();
        const docType = String(body.doc_type || '').toUpperCase().trim();
        const rawDocId = String(body.doc_id || '').trim();
        const wrongCode = String(body.wrong_code || '').toUpperCase().trim();
        if (!commessaCode || !docType || !rawDocId) {
          return sendJson(res, 400, { ok: false, error: 'Parametri mancanti (commessa_code, doc_type, doc_id).' });
        }
        const hubStorePath = path.join(DATA_DIR, 'cruscotto_store.json');
        if (!fs.existsSync(hubStorePath)) {
          return sendJson(res, 404, { ok: false, error: 'cruscotto_store.json non trovato.' });
        }
        const store = JSON.parse(fs.readFileSync(hubStorePath, 'utf8'));
        const cm = (store.commesse || []).find(c => String(c.quote_code || '').toUpperCase().trim() === commessaCode);
        if (!cm) {
          return sendJson(res, 404, { ok: false, error: `Commessa ${commessaCode} non trovata.` });
        }
        const fullDocId = `DOC-${docType}-${rawDocId}`;
        const gDoc = (store.giobbyDocs || []).find(d => d.id === fullDocId || String(d.giobby_id) === rawDocId);
        if (gDoc && wrongCode) {
          gDoc.reference = String(gDoc.reference || '').replace(new RegExp(`\\b${wrongCode}\\b`, 'gi'), commessaCode);
        }
        cm.docs = Array.isArray(cm.docs) ? cm.docs : [];
        const existing = cm.docs.find(ld => ld.doc_id === fullDocId || ld.id === fullDocId);
        if (existing) {
          existing.link_status = 'active';
          existing.link_source = 'manual';
          existing.match_confidence = 100;
        } else {
          cm.docs.push({
            doc_id: fullDocId,
            link_source: 'manual',
            link_status: 'active',
            match_confidence: 100
          });
        }
        writeJsonAtomic(hubStorePath, store, { pretty: false });
        invalidateCruscottoCache();
        return sendJson(res, 200, { ok: true, commessa_code: commessaCode, doc_id: fullDocId, wrong_code: wrongCode });
      }

      if (urlPath === '/api/hub/commessa/move-to-rimanenza' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const quoteCode = String(body.quote_code || body.commessa || '').trim();
        const commessaId = String(body.id || body.commessa_key || quoteCode).trim();
        const clientName = String(body.client_name || body.cliente || '').trim();
        if (!quoteCode && !commessaId && !clientName) {
          return sendJson(res, 400, { ok: false, error: 'Dati commessa mancanti.' });
        }
        const out = createRimanenzaReso({
          categoria: body.categoria === 'reso' ? 'reso' : 'rimanenza',
          stato: 'disponibile',
          codice_lotto: quoteCode || commessaId,
          partita: String(body.partita || body.quote_date || '').trim(),
          descrizione: clientName || quoteCode || commessaId,
          cliente_origine: clientName,
          commessa_origine: quoteCode,
          commessa_origine_id: commessaId,
          magazzino: body.categoria === 'reso' ? 'Area Resi' : 'G26',
          ubicazione: String(body.ubicazione || '').trim(),
          quantita: Number(body.quantita) > 0 ? Number(body.quantita) : 1,
          um: String(body.um || 'lotto').trim(),
          valore_unitario: Number(body.valore_totale || body.valore_unitario) || 0,
          note: String(body.note || `Spostato da card commessa ${quoteCode || commessaId}`).trim(),
          source_type: 'commessa'
        }, user, config);
        if (!out.ok) return sendJson(res, 400, out);
        const presences = findCommessaPresences({ quote_code: quoteCode, commessa_id: commessaId, client_name: clientName }, config);
        return sendJson(res, 200, {
          ok: true,
          item: out.item,
          presences
        });
      }

      if (urlPath === '/api/hub/rimanenze-resi' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = createRimanenzaReso(body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/hub/rimanenze-resi/') && urlPath.endsWith('/move') && req.method === 'POST') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/rimanenze-resi/'.length, -'/move'.length));
        const body = await readJsonBody(req);
        const out = moveLottoPartita(id, body, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/hub/rimanenze-resi/') && req.method === 'PATCH') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/rimanenze-resi/'.length));
        const body = await readJsonBody(req);
        const out = updateRimanenzaReso(id, body, user, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath.startsWith('/api/hub/rimanenze-resi/') && req.method === 'DELETE') {
        const id = decodeURIComponent(urlPath.slice('/api/hub/rimanenze-resi/'.length));
        const out = deleteRimanenzaReso(id, config);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/genesy/stats' && req.method === 'GET') {
        const sede = parsedUrl.searchParams.get('sede') || 'romagna';
        const fromDate = parsedUrl.searchParams.get('from') || '';
        const toDate = parsedUrl.searchParams.get('to') || '';
        return sendJson(res, 200, await getGenesyStatistiche({ sede, fromDate, toDate }, user, config));
      }

      if (urlPath === '/api/genesy/stats/concorrenza-zone/competitors' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = addConcorrenteZone(body || {});
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/genesy/stats/concorrenza-zone/competitors/') && req.method === 'DELETE') {
        const compId = decodeURIComponent(urlPath.slice('/api/genesy/stats/concorrenza-zone/competitors/'.length));
        const out = deleteConcorrenteZone(compId);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/genesy/stats/concorrenza-zone' && req.method === 'GET') {
        const zoneParam = parsedUrl.searchParams.get('zone') || 'all';
        const params = {
          sede: parsedUrl.searchParams.get('sede') || 'romagna',
          agent: parsedUrl.searchParams.get('agent') || 'all',
          zone: zoneParam,
          material: parsedUrl.searchParams.get('material') || 'all',
          contact: parsedUrl.searchParams.get('contact') || 'all',
          year: parsedUrl.searchParams.get('year') || 'all',
          execution_year: parsedUrl.searchParams.get('execution_year') || 'all',
          from: parsedUrl.searchParams.get('from') || '',
          to: parsedUrl.searchParams.get('to') || '',
          q: parsedUrl.searchParams.get('q') || '',
          min_quotes: parsedUrl.searchParams.get('min_quotes') || (zoneParam !== 'all' ? '1' : '3')
        };
        return sendJson(res, 200, await getConcorrenzaZone(params, user, config));
      }

      if (urlPath === '/api/genesy/stats/assistente-chiusura/notes' && req.method === 'POST') {
        const body = await new Promise((resolve, reject) => {
          let raw = '';
          let size = 0;
          const maxBytes = 20 * 1024 * 1024;
          req.on('data', chunk => {
            size += chunk.length;
            if (size > maxBytes) {
              reject(new Error('Payload audio troppo grande (max 20 MB).'));
              req.destroy();
              return;
            }
            raw += chunk;
          });
          req.on('end', () => {
            try { resolve(raw ? JSON.parse(raw) : {}); }
            catch (e) { reject(new Error('JSON non valido.')); }
          });
          req.on('error', reject);
        });
        const out = await analyzeAndSaveAppointmentNote(body || {}, user, config);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (urlPath.startsWith('/api/genesy/stats/assistente-chiusura/notes/') && req.method === 'DELETE') {
        const noteId = decodeURIComponent(urlPath.slice('/api/genesy/stats/assistente-chiusura/notes/'.length));
        const out = deleteAppointmentNote(noteId);
        return sendJson(res, out.ok ? 200 : 404, out);
      }

      if (urlPath === '/api/genesy/stats/assistente-chiusura' && req.method === 'GET') {
        const params = {
          sede: parsedUrl.searchParams.get('sede') || 'romagna',
          agent: parsedUrl.searchParams.get('agent') || 'all',
          zone: parsedUrl.searchParams.get('zone') || 'all',
          material: parsedUrl.searchParams.get('material') || 'all',
          contact: parsedUrl.searchParams.get('contact') || 'all',
          min_value: parsedUrl.searchParams.get('min_value') || '0',
          limit: parsedUrl.searchParams.get('limit') || '60',
          q: parsedUrl.searchParams.get('q') || ''
        };
        return sendJson(res, 200, await getAssistenteChiusura(params, user, config));
      }

      if (urlPath === '/api/genesy/stats/reportistica' && req.method === 'GET') {
        const params = {
          sede: parsedUrl.searchParams.get('sede') || 'romagna',
          mode: parsedUrl.searchParams.get('mode') || 'overview',
          groupBy: parsedUrl.searchParams.get('groupBy') || '',
          groupBy2: parsedUrl.searchParams.get('groupBy2') || '',
          year: parsedUrl.searchParams.get('year') || 'all',
          execution_year: parsedUrl.searchParams.get('execution_year') || 'all',
          from: parsedUrl.searchParams.get('from') || '',
          to: parsedUrl.searchParams.get('to') || '',
          agent: parsedUrl.searchParams.get('agent') || 'all',
          zone: parsedUrl.searchParams.get('zone') || 'all',
          material: parsedUrl.searchParams.get('material') || 'all',
          contact: parsedUrl.searchParams.get('contact') || 'all',
          job_type: parsedUrl.searchParams.get('job_type') || 'all',
          status: parsedUrl.searchParams.get('status') || 'all',
          min_eur: parsedUrl.searchParams.get('min_eur') || '',
          max_eur: parsedUrl.searchParams.get('max_eur') || '',
          sortBy: parsedUrl.searchParams.get('sortBy') || 'chiusi_eur',
          decking_only: parsedUrl.searchParams.get('decking_only') || '',
          q: parsedUrl.searchParams.get('q') || ''
        };
        return sendJson(res, 200, await getReportisticaBudget(params, user, config));
      }

      if (urlPath === '/api/genesy/stats/reportistica/export.xlsx' && req.method === 'GET') {
        const params = {
          sede: parsedUrl.searchParams.get('sede') || 'romagna',
          mode: parsedUrl.searchParams.get('mode') || 'overview',
          groupBy: parsedUrl.searchParams.get('groupBy') || '',
          groupBy2: parsedUrl.searchParams.get('groupBy2') || '',
          year: parsedUrl.searchParams.get('year') || 'all',
          execution_year: parsedUrl.searchParams.get('execution_year') || 'all',
          from: parsedUrl.searchParams.get('from') || '',
          to: parsedUrl.searchParams.get('to') || '',
          agent: parsedUrl.searchParams.get('agent') || 'all',
          zone: parsedUrl.searchParams.get('zone') || 'all',
          material: parsedUrl.searchParams.get('material') || 'all',
          contact: parsedUrl.searchParams.get('contact') || 'all',
          job_type: parsedUrl.searchParams.get('job_type') || 'all',
          status: parsedUrl.searchParams.get('status') || 'all',
          min_eur: parsedUrl.searchParams.get('min_eur') || '',
          max_eur: parsedUrl.searchParams.get('max_eur') || '',
          sortBy: parsedUrl.searchParams.get('sortBy') || 'chiusi_eur',
          decking_only: parsedUrl.searchParams.get('decking_only') || '',
          q: parsedUrl.searchParams.get('q') || ''
        };
        const out = await exportReportisticaBudgetXlsx(params, user, config);
        if (!out.ok) return sendJson(res, 400, out);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${out.filename}"`,
          'Content-Length': out.buffer.length
        });
        return res.end(out.buffer);
      }

      if (urlPath === '/api/commerciale/gestione-commesse' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') || '';
        const agente = parsedUrl.searchParams.get('agente') || '';
        const merce = parsedUrl.searchParams.get('merce') || '';
        const avanzamento = parsedUrl.searchParams.get('avanzamento') || '';
        const year = parsedUrl.searchParams.get('year') || '2026';
        const limit = parsedUrl.searchParams.get('limit') || '500';
        const data = await getGestioneCommesse({ q, agente, merce, avanzamento, year, limit }, user, config);
        return sendJson(res, 200, data);
      }

      if (urlPath === '/api/commerciale/gestione-commesse/price-search' && req.method === 'GET') {
        const query = parsedUrl.searchParams.get('q') || '';
        const code = parsedUrl.searchParams.get('code') || '';
        const supplier = parsedUrl.searchParams.get('supplier') || '';
        const source = parsedUrl.searchParams.get('source') || 'all';
        const limit = parsedUrl.searchParams.get('limit') || '25';
        return sendJson(res, 200, searchPricesForConteggioX({ query, code, supplier, source, limit }, config));
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/preview') && req.method === 'GET') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/preview'.length)).trim();
        const result = await getConteggioXPreview(code, user, config);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/set-conflict-choice') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/set-conflict-choice'.length)).trim();
        const body = await readJsonBody(req);
        const result = setConteggioXConflictChoice(code, body || {}, user);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/set-price') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/set-price'.length)).trim();
        const body = await readJsonBody(req);
        const result = setConteggioXRowPriceOverride(code, body || {}, user);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/toggle-oc-row') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/toggle-oc-row'.length)).trim();
        const body = await readJsonBody(req);
        const result = toggleConteggioXExcludedOcRow(code, body || {}, user);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/open') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/open'.length)).trim();
        const body = await readJsonBody(req);
        const result = await openConteggioXInExcel(code, body || {}, user, config);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/confirm-save') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/confirm-save'.length)).trim();
        const body = await readJsonBody(req);
        const result = confirmConteggioXSaved(code, body || {}, user);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/conteggio-x/download') && req.method === 'GET') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/conteggio-x/download'.length)).trim();
        const filePath = getConteggioXFilePath(code, user);
        if (!filePath) return sendJson(res, 404, { ok: false, error: 'File Conteggio X non trovato.' });
        res.writeHead(200, {
          'Content-Type': 'application/vnd.oasis.opendocument.spreadsheet',
          'Content-Disposition': `attachment; filename="${path.basename(filePath)}"`
        });
        return fs.createReadStream(filePath).pipe(res);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/plaud-pdf') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/plaud-pdf'.length)).trim();
        const body = await readJsonBody(req);
        const result = savePlaudPdfForCommessa(code, body || {}, user);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/plaud-pdf') && req.method === 'GET') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/plaud-pdf'.length)).trim();
        const filePath = getPlaudPdfFilePath(code, config);
        if (!filePath) return sendJson(res, 404, { ok: false, error: 'PDF Plaud non trovato.' });
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="${path.basename(filePath)}"`
        });
        return fs.createReadStream(filePath).pipe(res);
      }

      if (urlPath === '/api/commerciale/gestione-commesse/search-merce-docs' && req.method === 'GET') {
        const result = searchMerceDocsForCommessa({
          q: parsedUrl.searchParams.get('q') || '',
          docType: parsedUrl.searchParams.get('doc_type') || '',
          commessaKey: parsedUrl.searchParams.get('commessa_key') || '',
          limit: Number(parsedUrl.searchParams.get('limit')) || 30
        }, user, config);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/merce-link') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/merce-link'.length)).trim();
        const body = await readJsonBody(req);
        const result = setManualMerceDocLink(code, body || {}, user, config);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && urlPath.endsWith('/archive-storico') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length, -'/archive-storico'.length)).trim();
        const body = await readJsonBody(req);
        const result = archiveGestioneCommessaToStorico(code, body || {}, user, config);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (urlPath.startsWith('/api/commerciale/gestione-commesse/') && req.method === 'POST') {
        const code = decodeURIComponent(urlPath.slice('/api/commerciale/gestione-commesse/'.length)).trim();
        const body = await readJsonBody(req);
        const result = await updateGestioneCommessa(code, body || {}, user, config);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // 4b. Nuovo Cruscotto integrato (/api/nc/*)
      if (urlPath === '/api/nc/auth/session' && req.method === 'GET') {
        const perms = getEffectiveUserPermissions(user, config);
        const isPureAdmin = user.role === 'ADMIN' && (!perms.deptRole || perms.deptRole === 'ADMIN');
        return sendJson(res, 200, {
          ok: true,
          role: user.role,
          deptRole: perms.deptRole,
          isAdminValuation: isPureAdmin,
          user: user.user,
          label: user.label || (user.role === 'ADMIN' ? 'Admin / Operatore (Tutti)' : `Agente: ${user.user}`),
          hubSession: true
        });
      }

      if (urlPath.startsWith('/api/nc/')) {
        const {
          handleApiRequest: handleNcApiRequest,
          DEFAULT_ADMIN_PIN: NC_DEFAULT_ADMIN_PIN,
          DEFAULT_AGENT_PINS: NC_DEFAULT_AGENT_PINS
        } = await import('./lib/nc/api-core.js');
        const ncSubPath = '/api/' + urlPath.slice('/api/nc/'.length);
        const perms = getEffectiveUserPermissions(user, config);
        const isPureAdmin = user.role === 'ADMIN' && (!perms.deptRole || perms.deptRole === 'ADMIN');
        if (!isPureAdmin && (
          ncSubPath.startsWith('/api/invoices/') ||
          ncSubPath === '/api/warehouse/save-valuations' ||
          ncSubPath === '/api/warehouse/auto-value-from-giobby'
        )) {
          return sendJson(res, 403, { ok: false, error: 'Valorizzazione documenti d\'acquisto riservata solo agli Admin.' });
        }
        const body = (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')
          ? await readJsonBody(req, 25 * 1024 * 1024)
          : {};
        const ncHeaders = { ...req.headers };
        // Non fidarsi mai dell'header X-Cruscotto-Pin fornito dal client: deriva sempre dalla sessione Hub autenticata
        for (const hk of Object.keys(ncHeaders)) {
          if (hk.toLowerCase() === 'x-cruscotto-pin') delete ncHeaders[hk];
        }
        if (user.role === 'ADMIN') {
          const adminPin = String(config.CRUSCOTTO_PIN_ADMIN || '').trim()
            || String(config.CRUSCOTTO_ADMIN_PINS || '').split(/[,;]+/).map(s => s.trim()).filter(Boolean)[0]?.split(':')[0]?.trim()
            || '';
          if (adminPin) ncHeaders['x-cruscotto-pin'] = adminPin;
        } else {
          const rawAgents = String(config.CRUSCOTTO_AGENT_PINS || '');
          const match = rawAgents.split(/[,;]+/).map(s => s.trim()).find(e => e.split(':')[1]?.trim() === user.user);
          if (match) ncHeaders['x-cruscotto-pin'] = match.split(':')[0].trim();
        }
        const ncEnv = { ...process.env, ...config };
        const hubStorePath = path.join(DATA_DIR, 'cruscotto_store.json');
        const legacyNcPath = path.join(config.ANTIGRAVITY_ROOT || '', 'Nuovo Cruscotto', 'data', 'local_cruscotto.json');
        const snapPath = path.join(DATA_DIR, 'cloud_snapshot.json');
        const readNcStore = async () => {
          const cached = loadCruscottoStore(config);
          if (cached) return cached;
          const src = [hubStorePath, legacyNcPath, snapPath].find(p => p && fs.existsSync(p));
          if (!src) return null;
          try { return JSON.parse(fs.readFileSync(src, 'utf8')); } catch { return null; }
        };
        const writeNcStore = async (nextStore) => {
          if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
          writeJsonAtomic(hubStorePath, nextStore, { pretty: false });
          if (legacyNcPath && fs.existsSync(path.dirname(legacyNcPath))) {
            try { writeJsonAtomic(legacyNcPath, nextStore, { pretty: false }); } catch {}
          }
          invalidateCruscottoCache();
        };
        const apiRes = await handleNcApiRequest({
          method: req.method,
          urlPath: ncSubPath,
          searchParams: parsedUrl.searchParams,
          headers: ncHeaders,
          body,
          env: ncEnv,
          readStore: readNcStore,
          writeStore: writeNcStore
        });
        if (apiRes) {
          if (!isPureAdmin && ncSubPath === '/api/commesse' && apiRes.body && typeof apiRes.body === 'object') {
            apiRes.body.warehouseValuations = {};
          }
          return sendJson(res, apiRes.status, apiRes.body);
        }
        return sendJson(res, 404, { ok: false, error: 'Endpoint Cruscotto non trovato.' });
      }

      // 5. AI Query Engine
      if (urlPath === '/api/query' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const question = String(body.question || '').trim();
        if (!question) {
          return sendJson(res, 400, { ok: false, error: 'Inserisci una domanda.' });
        }
        const result = await runAiQuery(question, body.history || [], user, config);
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { ok: false, error: 'Endpoint non trovato.' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || 'Errore interno del server' });
    }
  }

  // Static files
  let reqFile = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  reqFile = path.normalize(reqFile).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, reqFile);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
  const ext = path.extname(fullPath).toLowerCase();
  const stat = fs.statSync(fullPath);
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      ...SECURITY_HEADERS,
      'ETag': etag,
      'Cache-Control': 'no-cache'
    });
    return res.end();
  }
  if (COMPRESSIBLE_EXTS.has(ext) && acceptsGzip(req) && stat.size >= 4096) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'ETag': etag,
      'Cache-Control': 'no-cache'
    });
    return fs.createReadStream(fullPath).pipe(zlib.createGzip()).pipe(res);
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'ETag': etag,
    'Cache-Control': 'no-cache'
  });
  fs.createReadStream(fullPath).pipe(res);
});

async function autoArchivePaidSaldi(configObj) {
  const m = await computeMarginalitaAndCashflowAsync({ limit: 2000, includeStoricoAi: false, includeDetailDocs: true }, { role: 'ADMIN' }, configObj);
  const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear: 2024, toYear: 2026, onlyEligible: true }, configObj);
  if (!scan?.ok) return { ok: false, archived_count: 0 };
  const toArchive = (scan.eligible_items || [])
    .filter(x => SALDO_CODES.has(String(x.saldo_code || '').toUpperCase()))
    .map(x => ({ ...x, storico_scope: 'both' }));
  if (toArchive.length === 0) return { ok: true, archived_count: 0 };
  const res = archiveToStoricoAi(toArchive, { user: 'auto-saldo', label: 'Auto (INTSAL/ESTSAL pagato)' }, configObj);
  return { ok: true, archived_count: res.added?.length || 0 };
}

let maintenanceChain = Promise.resolve();
function enqueueMaintenance(fn) {
  maintenanceChain = maintenanceChain.then(() => fn()).catch(() => {});
  return maintenanceChain;
}

const cfg = loadConfig();
const PORT = Number(process.env.PORT || cfg.PORT) || 4180;
const HOST = cfg.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
server.listen(PORT, HOST, () => {
  console.log(`🚀 Nexus — Parquet Romagna avviato su http://${HOST}:${PORT}`);
  hydrateHubAssociationsFromDb(cfg).catch(() => {});
  hydrateHubStateFromDb(cfg).catch(() => {});
  setInterval(() => {
    hydrateHubAssociationsFromDb(cfg).catch(() => {});
    hydrateHubStateFromDb(cfg).catch(() => {});
  }, 2 * 60 * 1000);
  setTimeout(() => {
    enqueueMaintenance(async () => {
      let needsSync = true;
      try {
        const st = getCruscottoStatus(cfg);
        const lastMs = Math.max(Date.parse(st?.lastSyncAt || '') || 0, Date.parse(st?.lastGiobbySyncAt || '') || 0);
        if (st?.connected && lastMs > 0 && (Date.now() - lastMs) < 30 * 60 * 1000) needsSync = false;
        // Su Render, se lo store base è già presente e popolato, evita il sync pesante a 5s dal boot (resta attivo il sync orario e manuale)
        if (process.env.RENDER && st?.connected && st.commesseCount > 0 && st.giobbyDocsCount > 0) needsSync = false;
      } catch {}
      if (needsSync) {
        const sr = await syncDirectGenesyAndGiobby(cfg).catch(() => null);
        const m1 = process.memoryUsage();
        console.log(`[boot] sync done ok=${Boolean(sr?.ok)} docs=${sr?.giobbyDocsCount || 0} rss=${Math.round(m1.rss / 1048576)}MB heap=${Math.round(m1.heapUsed / 1048576)}MB`);
        if (sr?.ok) {
          await new Promise(r => setTimeout(r, 2000));
          try { await autoArchivePaidSaldi(cfg); } catch {}
        }
        await syncGiobbyFtaRowRefs({ sede: 'romagna', maxDocs: 200, force: false }, cfg).catch(() => null);
      }
      const mem = process.memoryUsage();
      console.log(`[boot] maintenance done | rss=${Math.round(mem.rss / 1048576)}MB heap=${Math.round(mem.heapUsed / 1048576)}MB`);
    });
  }, 5000);
  setInterval(() => {
    enqueueMaintenance(async () => {
      const r = await syncDirectGenesyAndGiobby(cfg).catch(() => null);
      if (r?.ok) try { await autoArchivePaidSaldi(cfg); } catch {}
      await syncGiobbyFtaRowRefs({ sede: 'romagna', maxDocs: 200, force: false }, cfg).catch(() => null);
    });
  }, 60 * 60 * 1000);
});

