import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_ANTIGRAVITY_ROOT = path.resolve(__dirname, '..', '..');

function parseEnvFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      result[key] = val;
    }
  }
  return result;
}

let cachedConfig = null;
let cachedConfigTs = 0;
const CONFIG_CACHE_TTL_MS = 5000;

/**
 * Carica la configurazione unendo:
 * 1. Nuovo Cruscotto/.env.local (credenziali Giobby, Genesy, PIN Admin/Agenti)
 * 2. AI/.env.local (override locali + GEMINI_API_KEY)
 * 3. process.env
 */
export function loadConfig() {
  const now = Date.now();
  if (cachedConfig && (now - cachedConfigTs) < CONFIG_CACHE_TTL_MS) {
    return cachedConfig;
  }

  const aiEnvPath = path.join(APP_ROOT, '.env.local');
  const aiEnv = parseEnvFile(aiEnvPath);
  const antigravityRoot = aiEnv.ANTIGRAVITY_ROOT || process.env.ANTIGRAVITY_ROOT || DEFAULT_ANTIGRAVITY_ROOT;
  const cruscottoEnvPath = path.join(antigravityRoot, 'Nuovo Cruscotto', '.env.local');
  const cruscottoEnv = parseEnvFile(cruscottoEnvPath);

  const merged = {
    ...cruscottoEnv,
    ...aiEnv,
    ...process.env,
    ANTIGRAVITY_ROOT: antigravityRoot
  };

  cachedConfig = merged;
  cachedConfigTs = now;
  return merged;
}

export function saveEnvKey(keyName, value) {
  cachedConfig = null;
  cachedConfigTs = 0;
  const aiEnvPath = path.join(APP_ROOT, '.env.local');
  let lines = [];
  if (fs.existsSync(aiEnvPath)) {
    lines = fs.readFileSync(aiEnvPath, 'utf8').split(/\r?\n/);
  }
  let updated = false;
  lines = lines.map(line => {
    if (line.trim().startsWith(`${keyName}=`)) {
      updated = true;
      return `${keyName}=${String(value).trim()}`;
    }
    return line;
  });
  if (!updated) {
    lines.push(`${keyName}=${String(value).trim()}`);
  }
  fs.writeFileSync(aiEnvPath, lines.filter((l, i, a) => !(l === '' && i === a.length - 1)).join('\n') + '\n', 'utf8');
}

export function saveGeminiKey(apiKey) {
  saveEnvKey('GEMINI_API_KEY', apiKey);
}
