// Modulo Multi-PC per apertura PDF da Google Drive (_Client) in locale e su Render
const DRIVE_HANDLE_DB = 'hub_ai_drive_handles';
const DRIVE_HANDLE_STORE = 'handles';
const DRIVE_HANDLE_KEY = 'client_drive_root';
const DRIVE_BRIDGE_URL_KEY = 'hub_ai_drive_bridge_url';
const DEFAULT_DRIVE_FOLDER_ID = '1TEGZvM505eECNn1Z2r6T_y7ycBkqscs5';

function _escDriveHtml(s) {
  if (typeof escapeHtml === 'function') return escapeHtml(s);
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function openDriveHandleDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB non disponibile'));
    const req = indexedDB.open(DRIVE_HANDLE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DRIVE_HANDLE_STORE)) {
        db.createObjectStore(DRIVE_HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Errore IndexedDB'));
  });
}

async function getSavedDriveDirHandle() {
  try {
    const db = await openDriveHandleDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DRIVE_HANDLE_STORE, 'readonly');
      const req = tx.objectStore(DRIVE_HANDLE_STORE).get(DRIVE_HANDLE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function saveDriveDirHandle(handle) {
  const db = await openDriveHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRIVE_HANDLE_STORE, 'readwrite');
    const req = tx.objectStore(DRIVE_HANDLE_STORE).put(handle, DRIVE_HANDLE_KEY);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function clearSavedDriveDirHandle() {
  try {
    const db = await openDriveHandleDb();
    await new Promise((resolve) => {
      const tx = db.transaction(DRIVE_HANDLE_STORE, 'readwrite');
      tx.objectStore(DRIVE_HANDLE_STORE).delete(DRIVE_HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

async function pickLocalDriveClientFolder() {
  if (typeof window.showDirectoryPicker !== 'function') {
    throw new Error('Il tuo browser non supporta il collegamento diretto alle cartelle locali (usa Chrome o Edge su PC).');
  }
  let handle = await window.showDirectoryPicker({ mode: 'read' });
  try {
    const sub = await handle.getDirectoryHandle('_Client');
    if (sub) handle = sub;
  } catch {}
  await saveDriveDirHandle(handle);
  return handle;
}

async function readFileFromLocalDriveHandle(year, folder, name, { interactive = false } = {}) {
  const rootHandle = await getSavedDriveDirHandle();
  if (!rootHandle) return null;
  let perm = await rootHandle.queryPermission({ mode: 'read' });
  if (perm !== 'granted' && interactive) {
    perm = await rootHandle.requestPermission({ mode: 'read' });
  }
  if (perm !== 'granted') return null;

  const yearDir = await rootHandle.getDirectoryHandle(String(year));
  const clientDir = await yearDir.getDirectoryHandle(String(folder));
  const fileHandle = await clientDir.getFileHandle(String(name));
  const file = await fileHandle.getFile();
  return URL.createObjectURL(file);
}

function buildGoogleDriveSearchUrl(name, folderId = DEFAULT_DRIVE_FOLDER_ID) {
  if (name) {
    return `https://drive.google.com/drive/search?q=${encodeURIComponent(name)}`;
  }
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId || DEFAULT_DRIVE_FOLDER_ID)}`;
}

function openDriveConnectModal({ year, folder, name, driveFolderId = DEFAULT_DRIVE_FOLDER_ID, errorMsg = '', onConnected = null } = {}) {
  if (typeof state !== 'undefined' && state?.user?.role !== 'ADMIN') {
    alert('Solo Admin può accedere ai documenti Drive tramite AI.');
    return;
  }
  const existing = document.getElementById('drive-connect-modal');
  if (existing) existing.remove();

  const savedBridge = localStorage.getItem(DRIVE_BRIDGE_URL_KEY) || '';
  const searchUrl = buildGoogleDriveSearchUrl(name, driveFolderId);
  const folderUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(driveFolderId || DEFAULT_DRIVE_FOLDER_ID)}`;

  const modal = document.createElement('div');
  modal.id = 'drive-connect-modal';
  modal.className = 'modal-backdrop';
  modal.style.zIndex = '9999';
  modal.innerHTML = `
    <div class="modal-card" style="max-width:560px;width:94vw">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <h3 style="margin:0;font-size:16px">📁 Accesso Drive Multi-PC</h3>
        <button type="button" id="drive-modal-close" class="btn-ghost" style="padding:4px 10px">✕</button>
      </div>
      <p style="font-size:13px;color:var(--text-muted);margin:0 0 10px 0">
        ${_escDriveHtml(errorMsg || 'Impossibile aprire il file direttamente dal server.')}
        <br><span style="font-size:12px">Percorso richiesto: <code>${_escDriveHtml(`${year}/${folder}/${name}`)}</code></span>
      </p>

      <div style="border:1px solid rgba(56,189,248,0.35);border-radius:8px;padding:12px;background:rgba(56,189,248,0.06);margin-bottom:10px">
        <div style="font-weight:600;font-size:13px;margin-bottom:4px">1. Collega la cartella Drive di questo PC (Consigliato)</div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">
          Seleziona una volta sola la cartella <code>_Client</code> sul tuo Google Drive (funziona con qualsiasi lettera: <code>G:\\</code>, <code>H:\\</code>, <code>C:\\Users\\...</code>). Verrà ricordata su questo PC.
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" id="drive-pick-folder-btn" class="btn-primary" style="font-size:12px">📁 Collega cartella _Client</button>
          <button type="button" id="drive-unlink-folder-btn" class="btn-ghost" style="font-size:12px">Scollega cartella salvata</button>
        </div>
      </div>

      <div style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:12px;margin-bottom:10px">
        <div style="font-weight:600;font-size:13px;margin-bottom:4px">2. Oppure usa Server Locale come Bridge</div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:6px">
          Se hai Hub AI avviato in locale su questo PC (es. <code>http://127.0.0.1:4180</code>), puoi usarlo per leggere i PDF:
        </div>
        <div style="display:flex;gap:6px;align-items:center">
          <input type="text" id="drive-bridge-url-inp" value="${_escDriveHtml(savedBridge || 'http://127.0.0.1:4180')}" placeholder="http://127.0.0.1:4180" style="flex:1;font-size:12px;padding:6px 8px">
          <button type="button" id="drive-bridge-save-btn" class="btn-ghost" style="font-size:12px">Salva e riprova</button>
          <button type="button" id="drive-bridge-clear-btn" class="btn-ghost" style="font-size:12px" title="Disattiva bridge">✕</button>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding-top:4px">
        <a href="${_escDriveHtml(searchUrl)}" target="_blank" rel="noopener" class="btn-ghost" style="font-size:12px;text-decoration:none">🌐 Cerca file su Google Drive Web ↗</a>
        <a href="${_escDriveHtml(folderUrl)}" target="_blank" rel="noopener" class="btn-ghost" style="font-size:12px;text-decoration:none">📂 Apri cartella _Client su Drive ↗</a>
      </div>
      <div id="drive-connect-status" style="margin-top:8px;font-size:12px;color:#fbbf24"></div>
    </div>
  `;
  document.body.appendChild(modal);

  const statusEl = modal.querySelector('#drive-connect-status');
  const close = () => modal.remove();
  modal.querySelector('#drive-modal-close')?.addEventListener('click', close);
  modal.addEventListener('click', (ev) => { if (ev.target === modal) close(); });

  modal.querySelector('#drive-pick-folder-btn')?.addEventListener('click', async () => {
    try {
      await pickLocalDriveClientFolder();
      if (statusEl) statusEl.textContent = '✅ Cartella collegata! Riprovo ad aprire il file...';
      if (typeof onConnected === 'function') {
        close();
        await onConnected();
      } else {
        close();
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = `❌ ${err.message || 'Operazione annullata'}`;
    }
  });

  modal.querySelector('#drive-unlink-folder-btn')?.addEventListener('click', async () => {
    await clearSavedDriveDirHandle();
    if (statusEl) statusEl.textContent = 'Cartella locale scollegata da questo browser.';
  });

  modal.querySelector('#drive-bridge-save-btn')?.addEventListener('click', async () => {
    const val = (modal.querySelector('#drive-bridge-url-inp')?.value || '').trim().replace(/\/+$/, '');
    if (!val) return;
    localStorage.setItem(DRIVE_BRIDGE_URL_KEY, val);
    if (statusEl) statusEl.textContent = '✅ Bridge salvato! Riprovo ad aprire il file...';
    if (typeof onConnected === 'function') {
      close();
      await onConnected();
    } else {
      close();
    }
  });

  modal.querySelector('#drive-bridge-clear-btn')?.addEventListener('click', () => {
    localStorage.removeItem(DRIVE_BRIDGE_URL_KEY);
    const inp = modal.querySelector('#drive-bridge-url-inp');
    if (inp) inp.value = '';
    if (statusEl) statusEl.textContent = 'Bridge locale disattivato.';
  });
}

async function fetchDriveFileBlobUrl(year, folder, name) {
  if (typeof state !== 'undefined' && state?.user?.role !== 'ADMIN') {
    const err = new Error('Solo Admin può accedere ai documenti Drive tramite AI.');
    err.drivePayload = { year, folder, name, driveFolderId: DEFAULT_DRIVE_FOLDER_ID, code: 'FORBIDDEN' };
    throw err;
  }
  const qs = new URLSearchParams({ year, folder, name }).toString();
  const tok = typeof state !== 'undefined' && state?.token ? state.token : '';
  const headers = tok ? { Authorization: `Bearer ${tok}` } : {};
  const res = await fetch(`/api/hub/commercialista-rimanenze/drive-file?${qs}`, { headers });
  if (res.ok) {
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  let serverErr = { error: `Errore apertura file (${res.status})`, code: '', drive_folder_id: DEFAULT_DRIVE_FOLDER_ID };
  try {
    const j = await res.json();
    if (j && typeof j === 'object') serverErr = { ...serverErr, ...j };
  } catch {}

  try {
    const localBlobUrl = await readFileFromLocalDriveHandle(year, folder, name, { interactive: true });
    if (localBlobUrl) return localBlobUrl;
  } catch {}

  const bridgeBase = (localStorage.getItem(DRIVE_BRIDGE_URL_KEY) || '').trim().replace(/\/+$/, '');
  if (bridgeBase && bridgeBase !== window.location.origin) {
    try {
      const bRes = await fetch(`${bridgeBase}/api/hub/commercialista-rimanenze/drive-file?${qs}`, { headers });
      if (bRes.ok) {
        const blob = await bRes.blob();
        return URL.createObjectURL(blob);
      }
    } catch {}
  }

  const err = new Error(serverErr.error || 'File non trovato su Drive.');
  err.drivePayload = { year, folder, name, driveFolderId: serverErr.drive_folder_id || DEFAULT_DRIVE_FOLDER_ID, code: serverErr.code };
  throw err;
}

async function openDriveFileWithAuth(year, folder, name) {
  try {
    const url = await fetchDriveFileBlobUrl(year, folder, name);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    if (err?.drivePayload?.code === 'FORBIDDEN') {
      alert(err.message || 'Solo Admin può accedere ai documenti Drive tramite AI.');
      return;
    }
    if (err?.drivePayload) {
      openDriveConnectModal({
        ...err.drivePayload,
        errorMsg: err.message,
        onConnected: () => openDriveFileWithAuth(year, folder, name)
      });
      return;
    }
    throw err;
  }
}
