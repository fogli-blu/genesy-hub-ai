import crypto from 'node:crypto';
import { readPermissionsStore } from './permissions.js';

let runtimeFallbackSecret = null;

function getSessionSecret(config = {}) {
  if (config.SESSION_SECRET && config.SESSION_SECRET.trim()) {
    return config.SESSION_SECRET.trim();
  }
  if (!runtimeFallbackSecret) {
    // Derivato in modo deterministico dalle env locali se presenti, altrimenti random per sessione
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
    if (cleanPin === entryPin) {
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
  if (adminPin && cleanPin === adminPin) {
    return {
      ok: true,
      role: 'ADMIN',
      user: 'ADMIN',
      label: 'Amministratore (Accesso Completo)',
      authorizedSedi: ['romagna', 'bologna']
    };
  }

  for (const { pin: entryPin, name: agentName } of parsePinEntries(config.CRUSCOTTO_AGENT_PINS)) {
    if (cleanPin === entryPin) {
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
      if (cleanPin === eu.pin) {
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

  // Fallback di sicurezza se nessun PIN è configurato nell'ambiente
  if (!adminPin && !config.CRUSCOTTO_ADMIN_PINS && !config.CRUSCOTTO_AGENT_PINS && cleanPin === '1234') {
    return {
      ok: true,
      role: 'ADMIN',
      user: 'ADMIN',
      label: 'Amministratore (Demo)',
      authorizedSedi: ['romagna', 'bologna']
    };
  }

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

export function isCommessaVisibleToUser(commessa, user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  const targetAgent = String(user.user || '').toLowerCase().trim();
  const commessaAgent = String(commessa?.agent_name || '').toLowerCase().trim();
  if (!targetAgent || !commessaAgent) return false;
  return commessaAgent.includes(targetAgent) || targetAgent.includes(commessaAgent);
}

export function isCantiereVisibleToUser(cantiere, user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  const targetAgent = String(user.user || '').toLowerCase().trim();
  const cantiereAgent = String(
    cantiere?.commerciale_responsabile ||
    cantiere?.agente ||
    cantiere?.agent_name ||
    cantiere?.responsabile ||
    ''
  ).toLowerCase().trim();
  if (!cantiereAgent) return false;
  return cantiereAgent.includes(targetAgent) || targetAgent.includes(cantiereAgent);
}
