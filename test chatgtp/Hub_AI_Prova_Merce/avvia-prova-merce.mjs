import { createHash, randomInt } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const port = '4181';
const url = `http://127.0.0.1:${port}`;

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function sourceDirectory() {
  const suggested = path.join(os.homedir(), 'Il mio Drive', 'drive', 'Antigravity', 'AI');
  if (process.argv[2]) return path.resolve(process.argv[2].replace(/^"|"$/g, ''));
  if (await exists(path.join(suggested, 'server.js'))) return suggested;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const input = (await prompt.question('Incolla il percorso della cartella AI su Drive: ')).trim();
    if (!input) throw new Error('Percorso della cartella AI mancante.');
    return path.resolve(input.replace(/^"|"$/g, ''));
  } finally {
    prompt.close();
  }
}

async function verifyVersion(source) {
  const manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'versione-base.json'), 'utf8'));
  const different = [];
  for (const [file, hash] of Object.entries(manifest)) {
    const bytes = await fs.readFile(path.join(source, file));
    const actual = createHash('sha256').update(bytes).digest('hex');
    const normalized = createHash('sha256').update(bytes.toString('utf8').replace(/\r\n/g, '\n')).digest('hex');
    if (actual !== hash.raw && normalized !== hash.lf) different.push(file);
  }
  if (different.length) {
    throw new Error(`La versione locale è diversa da quella verificata (${different.join(', ')}). La prova richiede un adattamento a questi file.`);
  }
}

async function copySource(source) {
  const testRoot = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ParquetRomagna', 'ProveHubAI');
  await fs.mkdir(testRoot, { recursive: true });
  const dest = await fs.mkdtemp(path.join(testRoot, 'merce-'));
  for (const part of ['package.json', 'lib', 'public', 'scripts']) {
    await fs.cp(path.join(source, part), path.join(dest, part), {
      recursive: true,
      filter: async from => !(await fs.lstat(from)).isSymbolicLink()
    });
  }
  const data = [
    'cruscotto_store.json', 'live_cruscotto_cache.json', 'cloud_snapshot.json',
    'gestione_commesse_store.json', 'genesy_hub_store.json', 'permissions.json'
  ];
  await fs.mkdir(path.join(dest, 'data'));
  for (const file of data) {
    const from = path.join(source, 'data', file);
    if (await exists(from)) await fs.copyFile(from, path.join(dest, 'data', file));
  }
  if (!(await Promise.all(data.slice(0, 3).map(file => exists(path.join(dest, 'data', file))))).some(Boolean)) {
    throw new Error('Nella cartella AI manca una copia locale dei documenti Giobby. Apri il progetto abituale e aggiorna i dati prima della prova.');
  }
  await fs.cp(path.join(packageDir, 'modifiche'), dest, { recursive: true });
  return dest;
}

async function start() {
  const source = await sourceDirectory();
  await verifyVersion(source);
  const target = await copySource(source);
  const pin = String(randomInt(100000, 1000000));
  const inherited = ['Path', 'PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC'];
  const env = Object.fromEntries(inherited.filter(key => process.env[key]).map(key => [key, process.env[key]]));
  Object.assign(env, {
    HUB_AI_LOCAL_TEST: '1',
    ANTIGRAVITY_ROOT: target,
    HOST: '127.0.0.1',
    PORT: port,
    CRUSCOTTO_PIN_ADMIN: pin
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: target, env, stdio: ['inherit', 'pipe', 'inherit'] });
  child.once('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once('exit', code => { process.exitCode = code || 0; });
  let ready = false;
  child.stdout.on('data', chunk => {
    process.stdout.write(chunk);
    if (ready || !chunk.toString().includes(url)) return;
    ready = true;
    console.log(`PIN per questa prova: ${pin}`);
    console.log(`Cartella della prova: ${target}`);
    console.log('Apri Gestione Commesse e controlla la colonna Merce.');
    if (process.platform === 'win32') execFile('explorer.exe', [url], () => {});
  });
}

start().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
