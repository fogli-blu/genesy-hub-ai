import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { writeJsonAtomic, readJsonRecover } from './safe-json.js';

const PERMISSIONS_PATH = path.join(APP_ROOT, 'data', 'permissions.json');

export const ALL_VIEWS = [
  { id: 'ai', label: '🤖 Assistente AI', dept: 'AI & Hub' },
  { id: 'ciclo-commessa', label: '🔄 Ciclo Commessa', dept: 'AI & Hub' },
  { id: 'tickets', label: '🎫 Ticket Interni', dept: 'AI & Hub' },
  { id: 'cruscotto-op', label: '🚦 Cruscotto Operativo', dept: 'Magazzino' },
  { id: 'magazzino-listini', label: '🏷️ Magazzino & Listini', dept: 'Magazzino' },
  { id: 'rimanenze-resi', label: '🗄️ Rimanenze & Resi', dept: 'Magazzino' },
  { id: 'calendario-pose', label: '📅 Calendario Pose', dept: 'Cantieri & Pose' },
  { id: 'rapportini', label: '🛠️ Rapportini & Listini Posa', dept: 'Cantieri & Pose' },
  { id: 'scadenze', label: '🛡️ Scadenze & Sicurezza', dept: 'Cantieri & Pose' },
  { id: 'storico-ai', label: '💶 Fatturazione & Storico AI', dept: 'Amministrazione' },
  { id: 'bilancio-commesse', label: '⚖️ Bilancio & Competenza', dept: 'Amministrazione' },
  { id: 'commercialista-rimanenze', label: '📋 Rimanenze Commercialista', dept: 'Amministrazione' },
  { id: 'inventario', label: '📦 Inventario Bilancio', dept: 'Amministrazione' },
  { id: 'marginalita', label: '📊 Marginalità & Cash Flow', dept: 'Amministrazione' },
  { id: 'genesy-stats', label: '📈 Statistiche Genesy', dept: 'Commerciale' },
  { id: 'gestione-commesse', label: '📋 Gestione Commesse', dept: 'Commerciale' }
];

export const VALID_VIEW_IDS = new Set(ALL_VIEWS.map(v => v.id));

export const ROLES = ['ADMIN', 'MAGAZZINO', 'AMMINISTRAZIONE', 'CANTIERI', 'AGENT'];

export const DEFAULT_ROLE_VIEWS = {
  ADMIN: ALL_VIEWS.map(v => v.id),
  MAGAZZINO: ['ai', 'cruscotto-op', 'magazzino-listini', 'rimanenze-resi', 'ciclo-commessa', 'calendario-pose', 'tickets'],
  AMMINISTRAZIONE: ['ai', 'storico-ai', 'bilancio-commesse', 'commercialista-rimanenze', 'inventario', 'marginalita', 'ciclo-commessa', 'cruscotto-op', 'tickets'],
  CANTIERI: ['ai', 'calendario-pose', 'rapportini', 'scadenze', 'ciclo-commessa', 'cruscotto-op', 'tickets'],
  AGENT: ['ai', 'genesy-stats', 'gestione-commesse', 'calendario-pose', 'ciclo-commessa', 'tickets']
};

const DEFAULT_PERMISSION_EDITORS = ['fulvio', 'daniel', 'francesco'];

function normalizeViewList(list, fallback) {
  if (!Array.isArray(list)) return [...fallback];
  const filtered = list.filter(v => VALID_VIEW_IDS.has(v));
  return filtered.length > 0 ? [...new Set(filtered)] : [...fallback];
}

let _permCache = null;

export function readPermissionsStore() {
  let mtimeMs = 0;
  let size = 0;
  const exists = fs.existsSync(PERMISSIONS_PATH);
  if (exists) {
    try {
      const st = fs.statSync(PERMISSIONS_PATH);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {}
  }
  if (_permCache && _permCache.exists === exists && _permCache.mtimeMs === mtimeMs && _permCache.size === size) {
    return _permCache.data;
  }
  const raw = exists ? readJsonRecover(PERMISSIONS_PATH) : null;
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const roleViews = {};
  for (const role of ROLES) {
    roleViews[role] = normalizeViewList(base.roleViews?.[role], DEFAULT_ROLE_VIEWS[role]);
  }
  // ADMIN mantiene sempre almeno le viste base
  if (!roleViews.ADMIN.includes('ai')) roleViews.ADMIN.unshift('ai');
  if (roleViews.ADMIN.includes('bilancio-commesse') && !roleViews.ADMIN.includes('commercialista-rimanenze')) {
    roleViews.ADMIN.push('commercialista-rimanenze');
  }
  if (roleViews.AMMINISTRAZIONE.includes('bilancio-commesse') && !roleViews.AMMINISTRAZIONE.includes('commercialista-rimanenze')) {
    roleViews.AMMINISTRAZIONE.push('commercialista-rimanenze');
  }

  const userAssignments = {};
  if (base.userAssignments && typeof base.userAssignments === 'object') {
    for (const [name, cfg] of Object.entries(base.userAssignments)) {
      const cleanName = String(name || '').trim();
      if (!cleanName || !cfg || typeof cfg !== 'object') continue;
      const deptRole = ROLES.includes(cfg.role) ? cfg.role : 'ADMIN';
      const customViews = Array.isArray(cfg.customViews)
        ? cfg.customViews.filter(v => VALID_VIEW_IDS.has(v))
        : null;
      userAssignments[cleanName] = { role: deptRole, customViews };
    }
  }

  const extraUsers = [];
  if (Array.isArray(base.extraUsers)) {
    for (const u of base.extraUsers) {
      if (!u || !u.pin || !u.name) continue;
      extraUsers.push({
        name: String(u.name).trim(),
        pin: String(u.pin).trim(),
        role: ROLES.includes(u.role) ? u.role : 'MAGAZZINO',
        sede: u.sede === 'all' ? 'all' : 'romagna'
      });
    }
  }

  const result = {
    roleViews,
    userAssignments,
    extraUsers,
    updatedAt: base.updatedAt || null,
    updatedBy: base.updatedBy || null
  };
  _permCache = { exists, mtimeMs, size, data: result };
  return result;
}

export function canManagePermissions(user, config = {}) {
  if (!user || user.role !== 'ADMIN') return false;
  const nameLow = String(user.user || '').toLowerCase().trim();
  const rawList = String(config.CRUSCOTTO_PERMISSION_EDITORS || '').trim();
  const allowedNames = rawList
    ? rawList.split(/[,;]+/).map(s => s.toLowerCase().trim()).filter(Boolean)
    : DEFAULT_PERMISSION_EDITORS;
  return allowedNames.includes(nameLow);
}

export function getEffectiveUserPermissions(user, config = {}) {
  if (!user) {
    return { deptRole: 'AGENT', allowedViews: [], canManagePermissions: false };
  }
  const store = readPermissionsStore();
  const userName = String(user.user || '').trim();
  const assign = store.userAssignments[userName] || null;
  const defaultRole = user.deptRole && ROLES.includes(user.deptRole)
    ? user.deptRole
    : (user.role === 'ADMIN' ? 'ADMIN' : 'AGENT');
  const deptRole = assign?.role || defaultRole;
  const allowedViews = Array.isArray(assign?.customViews)
    ? assign.customViews
    : (store.roleViews[deptRole] || DEFAULT_ROLE_VIEWS[deptRole] || DEFAULT_ROLE_VIEWS.AGENT);

  return {
    deptRole,
    allowedViews: [...new Set(allowedViews)],
    canManagePermissions: canManagePermissions(user, config)
  };
}

export function canAccessView(user, viewId, config = {}) {
  if (!VALID_VIEW_IDS.has(viewId)) return true;
  const { allowedViews } = getEffectiveUserPermissions(user, config);
  return allowedViews.includes(viewId);
}

function parsePinNames(raw) {
  const names = [];
  for (const entry of String(raw || '').split(/[,;]+/)) {
    const trimmed = entry.trim();
    const idx = trimmed.indexOf(':');
    if (idx > 0) {
      const name = trimmed.slice(idx + 1).trim();
      if (name) names.push(name);
    }
  }
  return names;
}

export function getPermissionsState(config = {}) {
  const store = readPermissionsStore();
  const admins = parsePinNames(config.CRUSCOTTO_ADMIN_PINS);
  const agents = parsePinNames(config.CRUSCOTTO_AGENT_PINS);

  const knownUsers = [];
  const seen = new Set();
  for (const name of admins) {
    if (seen.has(name)) continue;
    seen.add(name);
    const assign = store.userAssignments[name];
    knownUsers.push({
      name,
      baseType: 'ADMIN',
      role: assign?.role || 'ADMIN',
      customViews: assign?.customViews || null,
      isExtra: false
    });
  }
  for (const name of agents) {
    if (seen.has(name)) continue;
    seen.add(name);
    const assign = store.userAssignments[name];
    knownUsers.push({
      name,
      baseType: 'AGENT',
      role: assign?.role || 'AGENT',
      customViews: assign?.customViews || null,
      isExtra: false
    });
  }
  for (const u of store.extraUsers) {
    if (seen.has(u.name)) continue;
    seen.add(u.name);
    const assign = store.userAssignments[u.name];
    knownUsers.push({
      name: u.name,
      baseType: 'EXTRA',
      role: assign?.role || u.role || 'MAGAZZINO',
      customViews: assign?.customViews || null,
      sede: u.sede || 'romagna',
      isExtra: true
    });
  }

  return {
    ok: true,
    allViews: ALL_VIEWS,
    roles: ROLES,
    roleViews: store.roleViews,
    userAssignments: store.userAssignments,
    knownUsers,
    extraUsers: store.extraUsers.map(u => ({ name: u.name, role: u.role, sede: u.sede })),
    updatedAt: store.updatedAt,
    updatedBy: store.updatedBy
  };
}

export function savePermissionsState(payload = {}, actorUser = {}, config = {}) {
  if (!canManagePermissions(actorUser, config)) {
    return { ok: false, status: 403, error: 'Solo Fulvio, Daniel e Francesco possono modificare ruoli e permessi.' };
  }

  const current = readPermissionsStore();
  const nextRoleViews = { ...current.roleViews };
  if (payload.roleViews && typeof payload.roleViews === 'object') {
    for (const role of ROLES) {
      if (Array.isArray(payload.roleViews[role])) {
        nextRoleViews[role] = normalizeViewList(payload.roleViews[role], current.roleViews[role]);
      }
    }
  }

  const nextAssignments = { ...current.userAssignments };
  if (payload.userAssignments && typeof payload.userAssignments === 'object') {
    for (const [name, cfg] of Object.entries(payload.userAssignments)) {
      const cleanName = String(name || '').trim();
      if (!cleanName || !cfg || typeof cfg !== 'object') continue;
      const role = ROLES.includes(cfg.role) ? cfg.role : 'ADMIN';
      const customViews = Array.isArray(cfg.customViews)
        ? cfg.customViews.filter(v => VALID_VIEW_IDS.has(v))
        : null;
      nextAssignments[cleanName] = { role, customViews };
    }
  }

  let nextExtraUsers = [...current.extraUsers];
  if (payload.addExtraUser && typeof payload.addExtraUser === 'object') {
    const name = String(payload.addExtraUser.name || '').trim();
    const pin = String(payload.addExtraUser.pin || '').trim();
    const role = ROLES.includes(payload.addExtraUser.role) ? payload.addExtraUser.role : 'MAGAZZINO';
    const sede = payload.addExtraUser.sede === 'all' ? 'all' : 'romagna';
    if (!name || !pin) {
      return { ok: false, status: 400, error: 'Nome e PIN sono obbligatori per il nuovo utente.' };
    }
    nextExtraUsers = nextExtraUsers.filter(u => u.name.toLowerCase() !== name.toLowerCase());
    nextExtraUsers.push({ name, pin, role, sede });
    nextAssignments[name] = { role, customViews: null };
  }
  if (payload.removeExtraUser) {
    const target = String(payload.removeExtraUser).trim().toLowerCase();
    nextExtraUsers = nextExtraUsers.filter(u => u.name.toLowerCase() !== target);
  }

  const saved = {
    roleViews: nextRoleViews,
    userAssignments: nextAssignments,
    extraUsers: nextExtraUsers,
    updatedAt: new Date().toISOString(),
    updatedBy: String(actorUser.user || 'ADMIN')
  };

  const dir = path.dirname(PERMISSIONS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(PERMISSIONS_PATH, saved);
  _permCache = null;

  return getPermissionsState(config);
}
