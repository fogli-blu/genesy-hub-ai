import crypto from 'node:crypto';
import { readPermissionsStore } from './permissions.js';

let runtimeFallbackSecret = null;
let warnedMissingSessionSecret = false;

function safePinEquals(a, b) {
  const s1 = String(a ?? '').trim();
  const s2 = String(b ?? '').trim();
  if (!s1 || !s2) return false;
  const h1 = crypto.createHash('sha256').update(s1).digest();
  const h2 = crypto.createHash('sha256').update(s2).digest();
  return crypto.timingSafeEqual(h1, h2);
}

function getSessionSecret(config = {}) {
  if (config.SESSION_SECRET && config.SESSION_SECRET.trim()) {
    return config.SESSION_SECRET.trim();
  }
  if (!runtimeFallbackSecret) {
    if (!warnedMissingSessionSecret) {
      warnedMissingSessionSecret = true;
      console.warn('[AUTH] ATTENZIONE: SESSION_SECRET non configurato. Imposta SESSION_SECRET (64 caratteri hex) in .env.local e su Render.');
    }
    // Derivato in modo deterministico dalle env locali se presenti, altrimenti random per processo
    const seed = config.CRUSCOTTO_PIN_ADMIN || config.GIOBBY_PASSWORD || '';
    runtimeFallbackSecret = seed
      ? crypto.createHash('sha256').update(`ai-hub-${seed}`).digest('hex')
      : crypto.randomBytes(32).toString('hex');
  }
  return runtimeFallbackSecret;
}

function parsePinEntries(raw) {
  const entries = [];
  for (const entry of String(raw || '').split(/[,;]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const pin = trimmed.slice(0, colonIdx).trim();
    const name = trimmed.slice(colonIdx + 1).trim();
    if (pin && name) entries.push({ pin, name });
  }
  return entries;
}

export function resolvePinAuth(pin, config = {}) {
  const cleanPin = String(pin ?? '').trim();
  if (!cleanPin) {
    return { ok: false, error: 'Inserisci il codice PIN.' };
  }

  for (const { pin: entryPin, name: adminName } of parsePinEntries(config.CRUSCOTTO_ADMIN_PINS)) {
    if (safePinEquals(cleanPin, entryPin)) {
      return {
        ok: true,
        role: 'ADMIN',
        user: adminName,
        label: `Amministratore: ${adminName}`,
        authorizedSedi: ['romagna', 'bologna']
      };
    }
  }

  const adminPin = String(config.CRUSCOTTO_PIN_ADMIN || '').trim();
  if (adminPin && safePinEquals(cleanPin, adminPin)) {
    return {
      ok: true,
      role: 'ADMIN',
      user: 'ADMIN',
      label: 'Amministratore (Accesso Completo)',
      authorizedSedi: ['romagna', 'bologna']
    };
  }

  for (const { pin: entryPin, name: agentName } of parsePinEntries(config.CRUSCOTTO_AGENT_PINS)) {
    if (safePinEquals(cleanPin, entryPin)) {
      return {
        ok: true,
        role: 'AGENT',
        user: agentName,
        label: `Agente: ${agentName}`,
        authorizedSedi: ['romagna']
      };
    }
  }

  // Utenti di reparto aggiuntivi configurati da Admin (data/permissions.json)
  try {
    const permStore = readPermissionsStore();
    for (const eu of (permStore.extraUsers || [])) {
      if (safePinEquals(cleanPin, eu.pin)) {
        return {
          ok: true,
          role: eu.role === 'AGENT' ? 'AGENT' : 'ADMIN',
          deptRole: eu.role,
          user: eu.name,
          label: `${eu.role}: ${eu.name}`,
          authorizedSedi: eu.sede === 'all' ? ['romagna', 'bologna'] : ['romagna']
        };
      }
    }
  } catch {}

  return { ok: false, error: 'Codice PIN non valido.' };
}

export function listAvailableAdmins(config = {}) {
  return parsePinEntries(config.CRUSCOTTO_ADMIN_PINS).map(e => e.name);
}

export function listAvailableAgents(config = {}) {
  return parsePinEntries(config.CRUSCOTTO_AGENT_PINS).map(e => e.name);
}

export function createSessionToken(userObj, config = {}) {
  const payload = {
    role: userObj.role,
    user: userObj.user,
    label: userObj.label,
    authorizedSedi: userObj.authorizedSedi || ['romagna'],
    exp: Date.now() + 24 * 60 * 60 * 1000
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret(config))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token, config = {}) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret(config))
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const cookieHeader = req.headers.cookie || '';
  for (const part of cookieHeader.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === 'ai_hub_token') {
      return decodeURIComponent(v.join('='));
    }
  }
  return null;
}

function matchAgentNameStrict(entityAgent, userName) {
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const a = norm(entityAgent);
  const u = norm(userName);
  if (!a || !u) return false;
  if (a === u) return true;
  const aTokens = a.split(' ').filter(t => t.length >= 2);
  const uTokens = u.split(' ').filter(t => t.length >= 2);
  if (aTokens.length === 0 || uTokens.length === 0) return false;
  const aSet = new Set(aTokens);
  const uSet = new Set(uTokens);
  // Tutte le parole intere dell'identificativo più corto devono coincidere esattamente (es. "Marco Rossi" vs "Rossi Marco" o "Marco" vs "Marco Rossi", ma NON "Marco" vs "Marcolini")
  if (uTokens.length <= aTokens.length) {
    return uTokens.every(t => aSet.has(t));
  }
  return aTokens.every(t => uSet.has(t));
}

export function isCommessaVisibleToUser(commessa, user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  return matchAgentNameStrict(commessa?.agent_name, user.user);
}

export function isCantiereVisibleToUser(cantiere, user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  const cantiereAgent =
    cantiere?.commerciale_responsabile ||
    cantiere?.agente ||
    cantiere?.agent_name ||
    cantiere?.responsabile ||
    '';
  return matchAgentNameStrict(cantiereAgent, user.user);
}
