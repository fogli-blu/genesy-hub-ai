import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, APP_ROOT } from '../lib/env.js';
import { writeJsonAtomic } from '../lib/safe-json.js';
import { runGenesySyncJob, runGiobbySyncJob } from '../lib/nc/api-core.js';

export async function runNuovoCruscottoSync(config = loadConfig()) {
  const hubDataDir = path.join(APP_ROOT, 'data');
  const hubStoreFile = path.join(hubDataDir, 'cruscotto_store.json');
  const ncRoot = path.join(config.ANTIGRAVITY_ROOT || '', 'Nuovo Cruscotto');
  const legacyEnvPath = path.join(ncRoot, '.env.local');
  const legacyDataFile = path.join(ncRoot, 'data', 'local_cruscotto.json');

  const env = { ...process.env, ...config };
  if (fs.existsSync(legacyEnvPath)) {
    for (const line of fs.readFileSync(legacyEnvPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const k = trimmed.slice(0, eq).trim();
        if (!env[k]) env[k] = trimmed.slice(eq + 1).trim();
      }
    }
  }

  const readStore = async () => {
    const src = fs.existsSync(hubStoreFile) ? hubStoreFile : legacyDataFile;
    if (!fs.existsSync(src)) return null;
    try { return JSON.parse(fs.readFileSync(src, 'utf8')); } catch { return null; }
  };
  const writeStore = async (nextStore) => {
    if (!fs.existsSync(hubDataDir)) fs.mkdirSync(hubDataDir, { recursive: true });
    writeJsonAtomic(hubStoreFile, nextStore, { pretty: false });
    // Mirror opzionale sul vecchio archivio finché la cartella esiste
    if (fs.existsSync(path.dirname(legacyDataFile))) {
      try { writeJsonAtomic(legacyDataFile, nextStore, { pretty: false }); } catch {}
    }
  };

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
