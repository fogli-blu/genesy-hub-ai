import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/env.js';

export async function runNuovoCruscottoSync(config = loadConfig()) {
  const ncRoot = path.join(config.ANTIGRAVITY_ROOT || '', 'Nuovo Cruscotto');
  const apiCorePath = path.join(ncRoot, 'lib', 'api-core.js');
  const envPath = path.join(ncRoot, '.env.local');
  const dataDir = path.join(ncRoot, 'data');
  const dataFile = path.join(dataDir, 'local_cruscotto.json');

  if (!fs.existsSync(apiCorePath)) {
    return { ok: false, skipped: true, reason: 'Nuovo Cruscotto non trovato in locale' };
  }

  const env = { ...process.env };
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    }
  }

  const readStore = async () => {
    if (!fs.existsSync(dataFile)) return null;
    try { return JSON.parse(fs.readFileSync(dataFile, 'utf8')); } catch { return null; }
  };
  const writeStore = async (nextStore) => {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(dataFile, JSON.stringify(nextStore, null, 2), 'utf8');
  };

  const { runGenesySyncJob, runGiobbySyncJob } = await import(pathToFileURL(apiCorePath).href);
  const g = await runGenesySyncJob(env, readStore, writeStore);
  const gb = await runGiobbySyncJob(env, readStore, writeStore);
  const finalStore = await readStore();

  return {
    ok: true,
    syncedAt: new Date().toISOString(),
    genesyClosedQuotes: g?.stats?.total_closed_genesy ?? null,
    giobbyDocs: gb?.matchStats?.total_giobby_docs ?? (finalStore?.giobbyDocs || []).length,
    autoLinked: gb?.matchStats?.auto_linked ?? null,
    commesseCount: (finalStore?.commesse || []).length
  };
}

// Se eseguito direttamente da CLI
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runNuovoCruscottoSync()
    .then(res => {
      console.log('Sync Nuovo Cruscotto:', JSON.stringify(res));
      if (!res.ok && !res.skipped) process.exit(1);
    })
    .catch(err => {
      console.error('Errore sync Nuovo Cruscotto:', err.message);
      process.exit(1);
    });
}
