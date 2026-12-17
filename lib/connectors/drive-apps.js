import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function getSchedaSupabaseCreds(config = {}) {
  const url = String(config.GENESY_SUPABASE_URL || config.HUB_SUPABASE_URL || process.env.GENESY_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(config.GENESY_SUPABASE_ANON_KEY || config.HUB_SUPABASE_ANON_KEY || process.env.GENESY_SUPABASE_ANON_KEY || '').trim();
  return { url, key };
}

function safeQuerySqlite(dbPath, query, searchTerms = []) {
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const matches = [];
    for (const { name } of tables) {
      const safeName = name.replace(/[^a-zA-Z0-9_]/g, '');
      if (!safeName) continue;
      const rows = db.prepare(`SELECT * FROM "${safeName}" LIMIT 300`).all();
      for (const row of rows) {
        const text = JSON.stringify(row).toLowerCase();
        if (searchTerms.length === 0 || searchTerms.every(t => text.includes(t))) {
          matches.push({ table: safeName, ...row });
          if (matches.length >= 15) return matches;
        }
      }
    }
    return matches;
  } catch (err) {
    return { error: err.message };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function searchCsvFile(filePath, searchTerms = [], maxRows = 15) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return [];
    const sep = lines[0].includes(';') ? ';' : ',';
    const headers = lines[0].split(sep).map(h => h.replace(/^"|"$/g, '').trim());
    const results = [];
    for (let i = 1; i < lines.length; i++) {
      const lineLower = lines[i].toLowerCase();
      if (searchTerms.length === 0 || searchTerms.every(t => lineLower.includes(t))) {
        const cols = lines[i].split(sep).map(c => c.replace(/^"|"$/g, '').trim());
        const obj = {};
        headers.forEach((h, idx) => {
          if (h) obj[h] = cols[idx] ?? '';
        });
        results.push(obj);
        if (results.length >= maxRows) break;
      }
    }
    return results;
  } catch {
    return [];
  }
}

export function getDriveAppsStatus(config) {
  const root = config.ANTIGRAVITY_ROOT;
  const apps = [
    { name: 'Nuovo Cruscotto', path: path.join(root, 'Nuovo Cruscotto', 'data', 'local_cruscotto.json') },
    { name: 'Gestione cantieri', path: path.join(root, 'Gestione cantieri', 'backend', 'cantieritech_data.json') },
    { name: 'Controllo ordini', path: path.join(root, 'Controllo ordini', 'test_debug', 'active.db') },
    { name: 'Decking', path: path.join(root, 'Decking', 'decking.db') },
    { name: 'Fogli blu', path: path.join(root, 'Fogli blu', 'anteprima_scostamenti_giobby.csv') },
    { name: 'Conciliazione prodotti', path: path.join(root, 'Conciliazione prodotti', 'server.js') },
    { name: 'Preventivi_v2.5', path: path.join(root, 'Preventivi', 'Preventivi_v2.5', 'server.js') },
    { name: 'Scheda di cantiere', path: path.join(root, 'Scheda di cantiere', 'server.js') },
    { name: 'Conteggi X', path: path.join(root, 'Conteggi X', 'app.py') },
    { name: 'KomunicAmm', path: path.join(root, 'KomunicAmm', 'index.html') },
    { name: 'app_cartelli', path: path.join(root, 'app_cartelli', 'index.html') }
  ];

  return apps.map(a => ({
    name: a.name,
    available: fs.existsSync(a.path)
  }));
}

export async function querySchedaPreventiviSupabase(query, user, config = {}) {
  try {
    const { url: baseUrl, key } = getSchedaSupabaseCreds(config);
    if (!baseUrl || !key) return [];
    const url = `${baseUrl}/rest/v1/quotes?select=id,code,quote_number,client_name,agent_name,status,date,total,notes&order=date.desc&limit=50`;
    const res = await fetch(url, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    let rows = await res.json();
    if (!Array.isArray(rows)) return [];

    if (user.role !== 'ADMIN') {
      const ag = String(user.user || '').toLowerCase();
      rows = rows.filter(r => String(r.agent_name || '').toLowerCase().includes(ag));
    }

    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      rows = rows.filter(r => {
        const txt = JSON.stringify(r).toLowerCase();
        return terms.every(t => txt.includes(t));
      });
    }
    return rows.slice(0, 15);
  } catch (err) {
    return { error: err.message };
  }
}

export async function searchOtherDriveApps({ query = '', appName = '' } = {}, user, config) {
  const root = config.ANTIGRAVITY_ROOT;
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const targetApp = String(appName || '').toLowerCase().trim();
  const out = {};

  if (!targetApp || targetApp.includes('ordini') || targetApp.includes('controllo')) {
    const dbPath = path.join(root, 'Controllo ordini', 'test_debug', 'active.db');
    const res = safeQuerySqlite(dbPath, query, terms);
    if (res && (!Array.isArray(res) || res.length > 0)) {
      out.controllo_ordini = res;
    }
  }

  if (!targetApp || targetApp.includes('decking')) {
    const dbPath = path.join(root, 'Decking', 'decking.db');
    const res = safeQuerySqlite(dbPath, query, terms);
    if (res && (!Array.isArray(res) || res.length > 0)) {
      out.decking = res;
    }
  }

  if (!targetApp || targetApp.includes('fogli') || targetApp.includes('giacenz') || targetApp.includes('scostament')) {
    const csv1 = searchCsvFile(path.join(root, 'Fogli blu', 'anteprima_scostamenti_giobby.csv'), terms, 10);
    const csv2 = searchCsvFile(path.join(root, 'Fogli blu', 'Giacenze_Corrette_MPR.csv'), terms, 10);
    if (csv1.length > 0 || csv2.length > 0) {
      out.fogli_blu = { scostamenti: csv1, giacenze_mpr: csv2 };
    }
  }

  if (!targetApp || targetApp.includes('preventiv') || targetApp.includes('scheda')) {
    const quotes = await querySchedaPreventiviSupabase(query, user, config);
    if (Array.isArray(quotes) && quotes.length > 0) {
      out.preventivi_scheda_cantiere = quotes;
    }
  }

  return {
    ok: true,
    query,
    results: out
  };
}
