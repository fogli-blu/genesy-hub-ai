const state = {
  user: null,
  activeTab: 'all',
  activeView: 'ai',
  loadedViews: new Set(),
  viewScroll: {},
  listini: null,
  cantieriCache: [],
  history: []
};

const $ = (sel) => document.querySelector(sel);

const NON_ADMIN_ALLOWED_API_WRITES = new Set([
  '/api/auth/logout',
  '/api/hub/dashboard-prefs',
  '/api/query',
  '/api/hub/export-table.xlsx',
  '/api/hub/tickets'
]);

function resetAppSessionUi() {
  state.user = null;
  state.loadedViews.clear();
  state.history = [];
  state.cantieriCache = [];
  state.listini = null;
  document.body.classList.remove('role-non-admin');
  const chatBox = $('#chat-messages');
  if (chatBox) chatBox.innerHTML = '';
  document.querySelectorAll('.hub-view').forEach(v => {
    if (v.id !== 'view-ai') {
      v.querySelectorAll('tbody, .kpi-grid, .cards-grid, .table-wrap, [data-dynamic-body]').forEach(el => {
        el.innerHTML = '';
      });
    }
  });
  const ncFrame = $('#nc-iframe');
  if (ncFrame) ncFrame.removeAttribute('src');
  $('#app-shell')?.classList.add('hidden');
  $('#login-screen')?.classList.remove('hidden');
}

async function api(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const pathOnly = String(url || '').split('?')[0];
  const isNonAdminTicketWrite = (
    (method === 'POST' && pathOnly.startsWith('/api/hub/tickets/') && pathOnly.endsWith('/messages')) ||
    (method === 'PATCH' && pathOnly.startsWith('/api/hub/tickets/'))
  );
  if (
    state?.user &&
    state.user.role !== 'ADMIN' &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
    !NON_ADMIN_ALLOWED_API_WRITES.has(pathOnly) &&
    !isNonAdminTicketWrite
  ) {
    throw new Error('Accesso in sola lettura: solo Admin può modificare i dati.');
  }
  const { headers: optHeaders, ...restOpts } = opts;
  const res = await fetch(url, {
    ...restOpts,
    headers: { 'Content-Type': 'application/json', ...(optHeaders || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && pathOnly !== '/api/auth/login') {
    resetAppSessionUi();
    throw new Error(data.error || 'Sessione scaduta: effettua nuovamente il login.');
  }
  if (!res.ok) {
    throw new Error(data.error || `Errore HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

function fmtDocLink(num, url) {
  const label = escapeHtml(num || '-');
  return isSafeHttpUrl(url)
    ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="Apri documento su Giobby">${label} ↗</a>`
    : label;
}

function renderMarkdown(md) {
  const lines = escapeHtml(md).split('\n');
  let html = '';
  let inTable = false;
  let inList = false;

  const formatInline = (s) => s
    .replace(/\b(20\d{2})-(\d{2})-(\d{2})\b/g, '$3/$2/$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s"'<>]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/&lt;br\s*\/?&gt;/gi, '<br>');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('|') && (line.match(/\|/g) || []).length >= 2) {
      if (inList) { html += '</ul>'; inList = false; }
      const lastPipe = line.lastIndexOf('|');
      const rowBody = line.slice(1, lastPipe);
      const trailing = line.slice(lastPipe + 1).trim();
      const cells = rowBody.split('|').map(c => c.trim());
      if (trailing && cells.length > 0) {
        cells[cells.length - 1] = cells[cells.length - 1] ? `${cells[cells.length - 1]} ${trailing}` : trailing;
      }
      if (cells.every(c => /^[-:]+$/.test(c))) continue;
      if (!inTable) {
        inTable = true;
        html += '<div class="msg-table-wrap"><table><thead><tr>' + cells.map(c => `<th>${formatInline(c)}</th>`).join('') + '</tr></thead><tbody>';
      } else {
        html += '<tr>' + cells.map(c => {
          const itFormatted = c.replace(/\b(20\d{2})-(\d{2})-(\d{2})\b/g, '$3/$2/$1');
          const isShort = /^\d{2}\/\d{2}\/\d{4}$/.test(itFormatted) || /^€\s?[-0-9.,]+$/.test(itFormatted);
          return `<td${isShort ? ' class="nowrap-cell"' : ''}>${formatInline(itFormatted)}</td>`;
        }).join('') + '</tr>';
      }
      continue;
    } else if (inTable) {
      if (line === '') {
        let nextNonEmpty = '';
        for (let j = i + 1; j < lines.length; j++) {
          const cand = lines[j].trim();
          if (cand !== '') { nextNonEmpty = cand; break; }
        }
        if (nextNonEmpty.startsWith('|') && (nextNonEmpty.match(/\|/g) || []).length >= 2) {
          continue;
        }
      }
      html += '</tbody></table></div>';
      inTable = false;
    }

    if (line.startsWith('- ') || line.startsWith('* ')) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${formatInline(line.slice(2))}</li>`;
      continue;
    } else if (inList) {
      html += '</ul>';
      inList = false;
    }

    if (line.startsWith('### ')) {
      html += `<h3>${formatInline(line.slice(4))}</h3>`;
    } else if (line.startsWith('## ')) {
      html += `<h3>${formatInline(line.slice(3))}</h3>`;
    } else if (line.startsWith('&gt; ')) {
      html += `<blockquote>${formatInline(line.slice(5))}</blockquote>`;
    } else if (line === '') {
      // skip
    } else {
      html += `<p>${formatInline(line)}</p>`;
    }
  }

  if (inTable) html += '</tbody></table></div>';
  if (inList) html += '</ul>';
  return html;
}

function appendMessage(role, text, meta = {}) {
  const box = $('#chat-messages');
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${role}`;

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.innerHTML = role === 'user' ? `<p>${escapeHtml(text)}</p>` : renderMarkdown(text);
  if (role === 'assistant') {
    wireTableRowStoricoButtons(body);
  }
  wrap.appendChild(body);

  if (meta.suggestions && meta.suggestions.length > 0) {
    const sugDiv = document.createElement('div');
    sugDiv.className = 'msg-suggestions';
    for (const s of meta.suggestions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.textContent = s;
      btn.addEventListener('click', () => sendQuestion(s));
      sugDiv.appendChild(btn);
    }
    wrap.appendChild(sugDiv);
  }

  if (meta.toolCalls && meta.toolCalls.length > 0) {
    const metaDiv = document.createElement('div');
    metaDiv.className = 'msg-meta';
    metaDiv.innerHTML = 'Fonti interrogate: ' + meta.toolCalls.map(t => `<span class="tool-tag">${escapeHtml(t.name)}</span>`).join('');
    wrap.appendChild(metaDiv);
  }

  if (role === 'assistant') {
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'msg-meta';
    actionsDiv.style.cssText = 'margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center';
    const xlBtn = document.createElement('button');
    xlBtn.type = 'button';
    xlBtn.className = 'btn-ghost';
    xlBtn.style.cssText = 'font-size:11.5px;padding:3px 9px';
    xlBtn.textContent = '📊 Scarica Excel (.xlsx)';
    xlBtn.addEventListener('click', () => exportAssistantMessageToExcel(body));
    actionsDiv.appendChild(xlBtn);

    const detected = extractCommessaFromAssistantMsg(body, meta);
    if (detected.code || detected.client) {
      const targetQuery = detected.code || detected.client;
      const cicloBtn = document.createElement('button');
      cicloBtn.type = 'button';
      cicloBtn.className = 'btn-ghost';
      cicloBtn.style.cssText = 'font-size:11.5px;padding:3px 9px';
      cicloBtn.textContent = `🔄 Ciclo Commessa (${targetQuery})`;
      cicloBtn.title = 'Apri direttamente il Ciclo Commessa per questa commessa';
      cicloBtn.addEventListener('click', () => {
        switchView('ciclo-commessa');
        if ($('#ciclo-search')) $('#ciclo-search').value = targetQuery;
        loadCicloCommessa(targetQuery);
      });
      actionsDiv.appendChild(cicloBtn);

      const gcQuery = detected.code || detected.client;
      const gcBtn = document.createElement('button');
      gcBtn.type = 'button';
      gcBtn.className = 'btn-ghost';
      gcBtn.style.cssText = 'font-size:11.5px;padding:3px 9px';
      gcBtn.textContent = `📋 Gestione Commesse (${gcQuery})`;
      gcBtn.title = 'Apri direttamente Gestione Commesse per questa commessa';
      gcBtn.addEventListener('click', () => {
        switchView('gestione-commesse');
        if ($('#gc-search')) $('#gc-search').value = gcQuery;
        if (typeof loadGestioneCommesse === 'function') loadGestioneCommesse();
      });
      actionsDiv.appendChild(gcBtn);
    }

    wrap.appendChild(actionsDiv);
  }

  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
}

function extractCommessaFromAssistantMsg(bodyEl, meta = {}) {
  const txt = String(bodyEl?.innerText || '');
  const cleanClient = v => String(v || '')
    .replace(/\s*\([^)]*(?:email|tel|@|cell|p\.?iva|c\.?f\.?)[^)]*\)\s*/gi, '')
    .replace(/\s*\([^)]*(?:email|tel|@|cell|p\.?iva|c\.?f\.?).*$/gi, '')
    .replace(/\s*\[[^\]]*\]\s*/g, '')
    .replace(/[*_`]/g, '')
    .trim();

  let code = '';
  let client = '';
  const codeMatch = txt.match(/Codice\s+Commessa\s*(?:\/\s*Preventivo)?\s*:\s*([A-Z0-9][A-Z0-9-]{2,24})/i);
  if (codeMatch && !/^ART-\d+$/i.test(codeMatch[1])) code = codeMatch[1].trim();
  const clientMatch = txt.match(/Cliente\s*:\s*([^\n\[\]]{2,80})/i);
  if (clientMatch) client = cleanClient(clientMatch[1]);

  if (!code || !client) {
    const tables = Array.from(bodyEl?.querySelectorAll('table') || []);
    for (const tbl of tables) {
      const ths = Array.from(tbl.querySelectorAll('thead th')).map(th => th.textContent.trim().toLowerCase());
      const tr = tbl.querySelector('tbody tr');
      if (!tr) continue;
      const tds = Array.from(tr.querySelectorAll('td'));
      // NON usare la colonna generica "codice" (spesso è codice articolo es. ART-1!)
      const cIdx = ths.findIndex(h => h === 'commessa' || h === 'codice commessa');
      const clIdx = ths.findIndex(h => h === 'cliente' || h === 'cliente genesy' || h === 'cliente giobby');
      if (!code && cIdx >= 0 && tds[cIdx]) {
        const val = tds[cIdx].textContent.trim();
        if (val && val !== '-' && !/^ART-\d+$/i.test(val)) code = val;
      }
      if (!client && clIdx >= 0 && tds[clIdx]) {
        const val = cleanClient(tds[clIdx].textContent);
        if (val && val !== '-') client = val;
      }
      if (code && client) break;
    }
  }

  // Fallback dal parametro della query del tool AI (es. "Valerio Velino" o "W0XO")
  const args = (meta.toolCalls || []).map(t => t?.args || t?.input || {}).find(a => a && (a.query || a.commessa || a.code));
  if (!code && !client && args) {
    const q = cleanClient(args.commessa || args.code || args.query || '');
    if (/^(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,20}$/i.test(q) && !/^ART-\d+$/i.test(q)) code = q;
    else if (q) client = q;
  }
  return { code, client };
}

function wireTableRowStoricoButtons(bodyEl) {
  const tables = Array.from(bodyEl.querySelectorAll('table'));
  for (const tbl of tables) {
    const headRow = tbl.querySelector('thead tr');
    const tbody = tbl.querySelector('tbody');
    if (!headRow || !tbody) continue;
    const ths = Array.from(headRow.querySelectorAll('th'));
    const headersLow = ths.map(th => th.textContent.trim().toLowerCase());
    const commIdx = headersLow.findIndex(h => h === 'commessa' || h === 'codice' || h === 'codice commessa');
    if (commIdx < 0) continue;

    const clientIdx = headersLow.findIndex(h => h === 'cliente' || h === 'cliente genesy' || h === 'cliente giobby');
    const sedeIdx = headersLow.findIndex(h => h === 'sede' || h === 'zona');
    const docIdx = headersLow.findIndex(h => h === 'n° doc.' || h === 'odv giobby');
    const tipoIdx = headersLow.findIndex(h => h === 'tipo');

    const actionTh = document.createElement('th');
    actionTh.textContent = 'Storico';
    actionTh.className = 'no-excel-col';
    headRow.appendChild(actionTh);

    for (const tr of Array.from(tbody.querySelectorAll('tr'))) {
      const tds = Array.from(tr.querySelectorAll('td'));
      for (let i = 0; i < headersLow.length; i++) {
        const h = headersLow[i];
        if (
          tds[i] &&
          (h === 'commessa' || h === 'codice' || h === 'codice commessa' ||
            h === 'cliente' || h === 'cliente genesy' || h === 'cliente giobby' || h === 'cantiere / cliente')
        ) {
          tds[i].style.textTransform = 'uppercase';
        }
      }
      const rawCode = (tds[commIdx]?.textContent || '').trim().toUpperCase();
      const validCode = /^[A-Z0-9-]{3,16}$/i.test(rawCode) && rawCode !== '-' ? rawCode : '';
      const clientName = clientIdx >= 0 ? (tds[clientIdx]?.textContent || '').trim() : '';
      const sedeVal = sedeIdx >= 0 ? (tds[sedeIdx]?.textContent || '').trim() : '';
      const docVal = docIdx >= 0 ? (tds[docIdx]?.textContent || '').trim() : '';
      const tipoVal = tipoIdx >= 0 ? (tds[tipoIdx]?.textContent || '').trim().toUpperCase() : '';
      const docPrefix = (tipoVal === 'ODA' || tipoVal === 'OF') ? 'ODA' : (headersLow[docIdx] === 'odv giobby' ? 'ODV' : 'DOC');
      const fallbackKey = !validCode && docVal && docVal !== '-'
        ? `${docPrefix}-${docVal}`
        : (!validCode && clientName && clientName !== '-' && !/nessun/i.test(clientName) ? clientName.slice(0, 40) : '');
      const targetKey = validCode || fallbackKey;

      const actionTd = document.createElement('td');
      actionTd.className = 'no-excel-col';
      actionTd.style.whiteSpace = 'nowrap';

      if (targetKey) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost';
        btn.style.cssText = 'font-size:11px;padding:2px 7px';
        btn.textContent = '🗄️ Storico';
        btn.title = `Sposta ${targetKey} in Storico AI`;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = 'Sposto...';
          try {
            await api('/api/hub/commessa/move-to-storico', {
              method: 'POST',
              body: JSON.stringify({
                quote_code: targetKey,
                id: targetKey,
                client_name: clientName && clientName !== '-' ? clientName : '',
                sede: sedeVal && sedeVal !== '-' ? sedeVal : ''
              })
            });
            btn.textContent = '✅ In Storico';
            tr.style.opacity = '0.45';
            loadExplorer().catch(() => {});
            if (state.activeView === 'storico-ai') loadStoricoAiView().catch(() => {});
          } catch (err) {
            btn.disabled = false;
            btn.textContent = '🗄️ Storico';
            alert(`Errore spostamento in Storico: ${err.message}`);
          }
        });
        actionTd.appendChild(btn);
      } else {
        actionTd.textContent = '-';
      }
      tr.appendChild(actionTd);
    }

    for (const a of Array.from(tbody.querySelectorAll('a[href^="#fix-giobby-code:"]'))) {
      const href = a.getAttribute('href') || '';
      const parts = href.replace('#fix-giobby-code:', '').split(':');
      if (parts.length < 4) continue;
      const [docType, docId, wrongCode, rightCode] = parts;
      const fixBtn = document.createElement('button');
      fixBtn.type = 'button';
      fixBtn.className = 'btn-ghost';
      fixBtn.style.cssText = 'font-size:11px;padding:2px 7px;margin-left:6px;border-color:#22c55e;color:#4ade80';
      fixBtn.textContent = a.textContent || `🔧 Correggi ${wrongCode} → ${rightCode}`;
      fixBtn.addEventListener('click', async () => {
        fixBtn.disabled = true;
        fixBtn.textContent = 'Correggo...';
        try {
          await api('/api/hub/commessa/fix-giobby-doc-code', {
            method: 'POST',
            body: JSON.stringify({
              commessa_code: rightCode,
              doc_type: docType,
              doc_id: docId,
              wrong_code: wrongCode
            })
          });
          fixBtn.textContent = `✅ Collegato a ${rightCode}`;
          const row = fixBtn.closest('tr');
          if (row) row.style.opacity = '0.5';
          loadExplorer().catch(() => {});
        } catch (err) {
          fixBtn.disabled = false;
          fixBtn.textContent = `🔧 Correggi ${wrongCode} → ${rightCode}`;
          alert(`Errore correzione: ${err.message}`);
        }
      });
      a.replaceWith(fixBtn);
    }
  }
}

async function exportAssistantMessageToExcel(bodyEl) {
  const tables = Array.from(bodyEl.querySelectorAll('table'));
  let headers = [];
  let rows = [];
  if (tables.length > 0) {
    const first = tables[0];
    headers = Array.from(first.querySelectorAll('thead th'))
      .filter(th => !th.classList.contains('no-excel-col'))
      .map(th => th.textContent.trim());
    for (const tbl of tables) {
      const trs = Array.from(tbl.querySelectorAll('tbody tr'));
      for (const tr of trs) {
        const cols = Array.from(tr.querySelectorAll('td'))
          .filter(td => !td.classList.contains('no-excel-col'))
          .map(td => td.textContent.trim());
        if (cols.length > 0) rows.push(cols);
      }
    }
  } else {
    headers = ['Risposta AI'];
    rows = (bodyEl.innerText || '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => [l]);
  }
  try {
    const res = await fetch('/api/hub/export-table.xlsx', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {})
      },
      body: JSON.stringify({
        sheetName: 'Estrazione AI',
        filename: `stampa_ai_${new Date().toISOString().slice(0, 10)}.xlsx`,
        headers,
        rows
      })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `stampa_ai_${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert(`Errore export Excel: ${err.message}`);
  }
}

async function sendQuestion(question) {
  const cleanQ = String(question || '').trim();
  if (!cleanQ) return;
  question = cleanQ;
  appendMessage('user', question);
  state.history.push({ role: 'user', text: question });
  if (state.history.length > 12) state.history = state.history.slice(-12);

  const input = $('#chat-input');
  const btn = $('#chat-send');
  input.value = '';
  input.disabled = true;
  btn.disabled = true;
  btn.textContent = 'Analizzo...';

  try {
    const res = await api('/api/query', {
      method: 'POST',
      body: JSON.stringify({ question, history: state.history.slice(-8) })
    });
    const answer = (res.warning ? `> ⚠️ ${res.warning}\n\n` : '') + (res.answer || 'Nessuna risposta.');
    appendMessage('assistant', answer, { toolCalls: res.toolCalls, suggestions: res.suggestions });
    state.history.push({ role: 'assistant', text: answer.slice(0, 2500) });
    if (state.history.length > 12) state.history = state.history.slice(-12);
  } catch (err) {
    appendMessage('assistant', `Errore durante la query: ${err.message}`);
  } finally {
    input.disabled = false;
    btn.disabled = false;
    btn.textContent = 'Invia';
    input.focus();
  }
}

async function loadKpis() {
  try {
    const k = await api('/api/kpis');
    if (!k.ok) return;
    $('#kpi-bar').innerHTML = `
      <div class="kpi-item">Commesse visibili: <b>${k.total_commesse}</b></div>
      <div class="kpi-item">Attive: <b>${k.by_operational_status?.active || 0}</b></div>
      <div class="kpi-item">Da verificare: <b>${k.by_operational_status?.to_verify || 0}</b></div>
      <div class="kpi-item">Materiali in ritardo: <b>${k.active_materials_in_ritardo}</b></div>
      <div class="kpi-item">Da ordinare: <b>${k.active_materials_da_ordinare}</b></div>
      <div class="kpi-item">Promemoria aperti: <b>${k.open_reminders}</b></div>
    `;
  } catch {}
}

function renderBillingBadge(sf, { inline = false } = {}) {
  if (state.user?.role !== 'ADMIN' || !sf) return '';
  const toneCls = sf.tone === 'ok' ? 'badge-ok' : sf.tone === 'warn' ? 'badge-warn' : sf.tone === 'err' ? 'badge-err' : 'muted-small';
  const amountParts = [];
  if (sf.totale_fatturato > 0) amountParts.push(fmtEur(sf.totale_fatturato));
  if (sf.totale_da_incassare > 0) amountParts.push(`da inc. ${fmtEur(sf.totale_da_incassare)}`);
  const rightText = amountParts.length > 0 ? `<span class="muted-small">${escapeHtml(amountParts.join(' · '))}</span>` : '';
  if (inline) {
    return `<div style="margin-top:2px"><span class="${toneCls}" style="font-size:11px">${escapeHtml(sf.label)}</span></div>`;
  }
  return `<div class="exp-billing"><span class="${toneCls}">${escapeHtml(sf.label)}</span>${rightText}</div>`;
}

function renderSpostaDropdownHtml(sizeStyle = 'padding:3px 7px;font-size:11px') {
  return `
    <div class="sposta-menu">
      <button type="button" class="btn-ghost btn-sposta-toggle" style="${sizeStyle}" title="Sposta in uno dei 3 Storici o in Rimanenze">📦 Sposta ▾</button>
      <div class="sposta-dropdown hidden">
        <button type="button" class="sposta-opt" data-target="storico_amministrazione">💶 Storico Amministrazione</button>
        <button type="button" class="sposta-opt" data-target="storico_magazzino">📦 Storico Magazzino</button>
        <button type="button" class="sposta-opt" data-target="storico_cantiere">🏗️ Storico Cantiere</button>
        <button type="button" class="sposta-opt" data-target="rimanenza">📦 Sposta in Rimanenze</button>
      </div>
    </div>
  `;
}

function wireSpostaDropdown(card, commessaData) {
  const toggle = card.querySelector('.btn-sposta-toggle');
  const dropdown = card.querySelector('.sposta-dropdown');
  if (!toggle || !dropdown) return;

  toggle.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasHidden = dropdown.classList.contains('hidden');
    document.querySelectorAll('.sposta-dropdown').forEach(d => d.classList.add('hidden'));
    if (wasHidden) dropdown.classList.remove('hidden');
  });

  dropdown.querySelectorAll('.sposta-opt').forEach(opt => {
    opt.addEventListener('click', (ev) => {
      ev.stopPropagation();
      dropdown.classList.add('hidden');
      moveCommessaFromCard(commessaData, opt.dataset.target);
    });
  });
}

document.addEventListener('click', () => {
  document.querySelectorAll('.sposta-dropdown').forEach(d => d.classList.add('hidden'));
});

function openCommessaInNuovoCruscotto(commessaId, quoteCode) {
  switchView('cruscotto-op');
  setCopMode('nc');
  const iframe = $('#cop-nc-iframe');
  if (!iframe) return;
  const target = quoteCode || commessaId || '';
  const currentSrc = iframe.getAttribute('src') || '';
  if (!currentSrc) {
    iframe.setAttribute('src', `/nc/index.html?v=3.9&embedded=1&commessa=${encodeURIComponent(target)}`);
  } else {
    iframe.contentWindow?.postMessage({ type: 'open-commessa', commessaId, quoteCode }, window.location.origin);
  }
}

window.addEventListener('message', (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type === 'nc-commessa-updated') {
    loadExplorer();
  }
});

let _explorerAbort = null;
async function loadExplorer({ _retried = false } = {}) {
  if (_explorerAbort) _explorerAbort.abort();
  const ctrl = new AbortController();
  _explorerAbort = ctrl;
  const q = $('#explorer-search').value.trim();
  const filter = state.activeTab || 'all';
  const list = $('#explorer-list');
  list.innerHTML = '<div class="muted-small" style="padding:10px">Caricamento...</div>';
  try {
    const data = await api(`/api/explorer?q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter)}&limit=40`, {
      signal: ctrl.signal
    });
    if (_explorerAbort !== ctrl) return;
    if (!data.items || data.items.length === 0) {
      list.innerHTML = '<div class="muted-small" style="padding:10px">Nessun risultato trovato.</div>';
      return;
    }
    list.innerHTML = '';
    const kindLabels = {
      both: '<span class="exp-kind exp-kind-both">Commessa + Cantiere</span>',
      commessa: '<span class="exp-kind exp-kind-comm">Commessa</span>',
      cantiere: '<span class="exp-kind exp-kind-cant">Cantiere</span>'
    };
    for (const item of data.items) {
      const card = document.createElement('div');
      card.className = item.is_new ? 'exp-card is-new' : 'exp-card';
      const hasCommessa = item.kind !== 'cantiere' || Boolean(item.quote_code);
      const quoteDateTxt = item.quote_date ? ` · ${fmtDateIt(item.quote_date)}` : '';
      const newBadgeHtml = item.is_new ? '<button type="button" class="exp-new-badge" title="Apri in Gestione Commesse e Magazzino">✨ Nuovo</button>' : '';
      const primaryLeft = hasCommessa
        ? `${String(item.quote_code || item.id).toUpperCase()}${quoteDateTxt}`
        : (item.cantiere_indirizzo || '');
      const primaryRight = item.kind !== 'cantiere'
        ? `${item.operational_status || '-'} · ${item.materials_count || 0} mat`
        : (item.cantiere_stato || '');
      const cantiereSub = item.kind === 'both' && (item.cantiere_indirizzo || item.cantiere_stato)
        ? `<div class="exp-sub" style="margin-top:2px"><span>🏗️ ${escapeHtml(item.cantiere_indirizzo || item.cantiere_nome || '')}</span><span>${escapeHtml(item.cantiere_stato || '')}</span></div>`
        : '';

      card.innerHTML = `
        <div class="exp-title">
          <span>${escapeHtml(String(item.client_name || 'CLIENTE N/D').toUpperCase())}</span>
          <span style="display:flex;gap:4px;align-items:center;flex-shrink:0;">${newBadgeHtml}${kindLabels[item.kind] || ''}</span>
        </div>
        <div class="exp-sub">
          <span>${escapeHtml(primaryLeft)}</span>
          <span>${escapeHtml(primaryRight)}</span>
        </div>
        ${cantiereSub}
        ${renderBillingBadge(item.stato_fatturazione)}
        ${hasCommessa ? `<div class="exp-card-actions" style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">${renderSpostaDropdownHtml('padding:3px 7px;font-size:11px')}</div>` : ''}
      `;
      if (hasCommessa) {
        wireSpostaDropdown(card, {
          id: item.id,
          quote_code: item.quote_code || item.id,
          client_name: item.client_name || '',
          zona: item.sede_code || ''
        });
      }
      card.querySelector('.exp-new-badge')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openCommessaInNuovoCruscotto(item.id, item.quote_code || item.id);
      });
      card.addEventListener('click', () => {
        if (item.kind === 'both') {
          sendQuestion(`Analizza nel dettaglio la commessa ${item.quote_code || item.id} (${item.client_name || ''}) e il cantiere collegato "${item.cantiere_nome || item.cantiere_id}": materiali, documenti Giobby, sopralluoghi, pose artigiani e note.`);
        } else if (item.kind === 'cantiere') {
          sendQuestion(`Analizza il cantiere "${item.cantiere_nome || item.id}": sopralluoghi, pose artigiani, SAL, documenti Giobby e commessa associata.`);
        } else {
          sendQuestion(`Analizza nel dettaglio la commessa ${item.quote_code || item.id} (${item.client_name || ''}): materiali, documenti Giobby, eventuali cantieri collegati e note.`);
        }
      });
      list.appendChild(card);
    }
  } catch (err) {
    if (ctrl.signal.aborted || err?.name === 'AbortError' || /aborted/i.test(String(err?.message || ''))) {
      return;
    }
    if (!_retried && /\b50[234]\b/.test(String(err?.message || ''))) {
      setTimeout(() => {
        if (_explorerAbort === ctrl) loadExplorer({ _retried: true });
      }, 2000);
      return;
    }
    if (_explorerAbort === ctrl) {
      list.innerHTML = `<div class="error-msg" style="padding:10px">${escapeHtml(err.message)}</div>`;
    }
  }
}

async function refreshStatus() {
  const s = await api('/api/status');
  const badge = $('#ai-mode-badge');
  if (s.geminiConfigured) {
    badge.textContent = `AI: ${s.geminiModel}`;
    badge.className = 'pill pill-ok';
  } else if (s.groqConfigured) {
    badge.textContent = `AI: Groq (${s.groqModel})`;
    badge.className = 'pill pill-ok';
  } else {
    badge.textContent = 'AI: Ricerca Locale (Free)';
    badge.className = 'pill pill-warn';
  }
  return s;
}

async function enterApp(user) {
  state.user = user;
  const isAdmin = user.role === 'ADMIN';
  document.body.classList.toggle('role-non-admin', !isAdmin);
  $('#login-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');
  $('#user-badge').textContent = isAdmin ? (user.label || user.user) : `${user.label || user.user} (Sola lettura)`;
  if (user.role === 'ADMIN') {
    $('#btn-settings').classList.remove('hidden');
  } else {
    $('#btn-settings').classList.add('hidden');
  }
  $('#btn-permissions')?.classList.toggle('hidden', !user.canManagePermissions);
  const prefs = await loadDashboardPrefs(user);
  applyDashboardPrefs(prefs, { switchToDefault: false });
  const allowedSet = Array.isArray(user.allowedViews) ? new Set(user.allowedViews) : null;
  const effectiveVisible = allowedSet ? prefs.visibleViews.filter(v => allowedSet.has(v)) : prefs.visibleViews;
  const requestedView = new URLSearchParams(window.location.search).get('view');
  const initialView = (requestedView && effectiveVisible.includes(requestedView))
    ? requestedView
    : (effectiveVisible.includes('ai') ? 'ai' : (effectiveVisible[0] || prefs.defaultView));
  switchView(initialView);
  startTicketPolling();
  await refreshStatus();
}

// Event Listeners
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#login-error');
  errEl.classList.add('hidden');
  try {
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ pin: $('#pin-input').value })
    });
    $('#pin-input').value = '';
    await enterApp(res.user);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

$('#btn-logout').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {}
  resetAppSessionUi();
});

$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  sendQuestion($('#chat-input').value);
});

document.querySelectorAll('.chip[data-q]').forEach(btn => {
  btn.addEventListener('click', () => sendQuestion(btn.dataset.q));
});

const SAVED_QUERIES_KEY = 'hub_ai_saved_queries_v1';
const DEFAULT_SAVED_QUERIES = [
  { id: 'def-ftv', label: '🧾 FTV non pagate', query: 'Mostrami tutti i clienti con fatture FTV non pagate o parziali ordinati per importo da incassare.' },
  { id: 'def-pag-live', label: '💶 Pagamenti Live Cliente', query: 'Mostrami da Giobby live lo stato pagamenti e acconti di <CLIENTE> con data invio, importo e data pagamento per ogni fattura.' },
  { id: 'def-costi-4', label: '🧱 Costi 4 voci', query: 'Analizza i costi della commessa <COMMESSA> suddivisi in costo materiale, prodotti da magazzino, lavorazioni esterne e altro.' },
  { id: 'def-match', label: '🔗 Abbina Giobby liberi', query: 'Trova e abbina i documenti Giobby non ancora associati alle commesse senza associazione.' }
];

const REMOVED_DEFAULT_QUERY_IDS = new Set(['def-of-no-em', 'def-odv-discrep', 'def-giacenze-comm']);

function loadSavedQueries() {
  try {
    const raw = localStorage.getItem(SAVED_QUERIES_KEY);
    if (!raw) {
      localStorage.setItem(SAVED_QUERIES_KEY, JSON.stringify(DEFAULT_SAVED_QUERIES));
      return DEFAULT_SAVED_QUERIES.slice();
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cleaned = parsed.filter(x => x && !REMOVED_DEFAULT_QUERY_IDS.has(x.id));
    if (cleaned.length !== parsed.length) {
      localStorage.setItem(SAVED_QUERIES_KEY, JSON.stringify(cleaned));
    }
    return cleaned;
  } catch {
    return DEFAULT_SAVED_QUERIES.slice();
  }
}

function saveQueriesList(list) {
  localStorage.setItem(SAVED_QUERIES_KEY, JSON.stringify(list));
}

function renderSavedQueries() {
  const container = $('#saved-queries-list');
  if (!container) return;
  const list = loadSavedQueries();
  if (list.length === 0) {
    container.innerHTML = '<span class="muted-small">Nessuna query salvata</span>';
    return;
  }
  container.innerHTML = list.map(item => `
    <span class="saved-chip" title="${escapeHtml(item.query)}">
      <button class="saved-chip-run" data-id="${escapeHtml(item.id)}" type="button">${escapeHtml(item.label)}</button>
      <button class="saved-chip-del" data-del="${escapeHtml(item.id)}" type="button" title="Elimina">&times;</button>
    </span>
  `).join('');

  container.querySelectorAll('.saved-chip-run').forEach(btn => {
    btn.addEventListener('click', () => {
      const item = loadSavedQueries().find(x => x.id === btn.dataset.id);
      if (!item) return;
      if (/<[A-Z_]+>/.test(item.query)) {
        const input = $('#chat-input');
        input.value = item.query;
        input.focus();
      } else {
        sendQuestion(item.query);
      }
    });
  });

  container.querySelectorAll('.saved-chip-del').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = loadSavedQueries().filter(x => x.id !== btn.dataset.del);
      saveQueriesList(next);
      renderSavedQueries();
    });
  });
}

function promptAndSaveQuery(prefillQuery = '') {
  const query = (prefillQuery || prompt('Scrivi il testo della query da salvare (puoi usare <CLIENTE> o <COMMESSA> come segnaposto):') || '').trim();
  if (!query) return;
  const defaultLabel = query.length > 26 ? `${query.slice(0, 26)}...` : query;
  const label = (prompt('Nome breve per il pulsante:', defaultLabel) || '').trim();
  if (!label) return;
  const list = loadSavedQueries();
  list.unshift({ id: `q-${Date.now()}`, label, query });
  saveQueriesList(list.slice(0, 30));
  renderSavedQueries();
}

$('#btn-save-query')?.addEventListener('click', () => promptAndSaveQuery($('#chat-input')?.value || ''));
$('#btn-save-current-query')?.addEventListener('click', () => promptAndSaveQuery($('#chat-input')?.value || ''));
renderSavedQueries();

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeTab = btn.dataset.tab;
    loadExplorer();
  });
});

let searchTimer = null;
$('#explorer-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadExplorer, 250);
});

$('#btn-status').addEventListener('click', async () => {
  $('#modal-status').classList.remove('hidden');
  const content = $('#status-content');
  content.innerHTML = 'Verifica connessioni in corso...';
  try {
    const s = await refreshStatus();
    const row = (label, ok, detail) => `
      <div class="status-row">
        <span><strong>${escapeHtml(label)}</strong></span>
        <span>${ok ? '🟢 Attivo' : '🔴 Non configurato'} ${detail ? `(${escapeHtml(detail)})` : ''}</span>
      </div>`;
    content.innerHTML =
      row('Groq AI', s.groqConfigured, s.groqConfigured ? s.groqModel : 'Non configurato') +
      row('Gemini AI', s.geminiConfigured, s.geminiConfigured ? s.geminiModel : 'Non configurato') +
      row('Nuovo Cruscotto', s.cruscotto?.connected, `${s.cruscotto?.commesseCount || 0} commesse`) +
      row('Gestione Cantieri', s.cantieri?.connected, `${s.cantieri?.cantieriCount || 0} cantieri`) +
      row('Giobby Live (Romagna)', s.giobbyLive?.romagnaConfigured, 'REST API') +
      row('Giobby Live (Bologna)', s.giobbyLive?.bolognaConfigured, 'REST API') +
      '<h4 style="margin:14px 0 6px">Altre App nel Drive</h4>' +
      (s.driveApps || []).map(a => row(a.name, a.available, '')).join('');
  } catch (err) {
    content.innerHTML = `<p class="error-msg">${escapeHtml(err.message)}</p>`;
  }
});

function renderDriveSettingsStatus(driveClient) {
  const inp = $('#drive-path-input');
  const statusEl = $('#drive-current-status');
  if (inp && driveClient) {
    inp.value = driveClient.configuredBase || '';
  }
  if (!statusEl) return;
  if (!driveClient) {
    statusEl.textContent = '';
    return;
  }
  const confLabel = driveClient.configuredBase ? `<code>${escapeHtml(driveClient.configuredBase)}</code>` : '<em>Automatico (C:–Z:)</em>';
  if (driveClient.available) {
    statusEl.innerHTML = `✅ Impostato: ${confLabel} · Rilevato: <code>${escapeHtml(driveClient.resolvedBase)}</code>`;
    statusEl.style.color = '#4ade80';
  } else {
    statusEl.innerHTML = `⚠️ Impostato: ${confLabel} · Cartella <code>_Client</code> non raggiungibile dal server (verifica Google Drive, lettera USB o usa "Collega _Client (Browser)").`;
    statusEl.style.color = '#fbbf24';
  }
}

$('#btn-settings').addEventListener('click', async () => {
  $('#modal-settings').classList.remove('hidden');
  const msg = $('#drive-save-msg');
  if (msg) msg.textContent = '';
  try {
    const s = await refreshStatus();
    renderDriveSettingsStatus(s?.driveClient);
  } catch {}
});

document.querySelectorAll('.btn-close').forEach(btn => {
  btn.addEventListener('click', () => {
    $(`#${btn.dataset.close}`).classList.add('hidden');
  });
});

$('#groq-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#groq-save-msg');
  try {
    const res = await api('/api/settings/groq', {
      method: 'POST',
      body: JSON.stringify({ apiKey: $('#groq-key-input').value })
    });
    msg.textContent = res.message;
    $('#groq-key-input').value = '';
    await refreshStatus();
  } catch (err) {
    msg.textContent = `Errore: ${err.message}`;
  }
});

$('#gemini-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#gemini-save-msg');
  try {
    const res = await api('/api/settings/gemini', {
      method: 'POST',
      body: JSON.stringify({ apiKey: $('#gemini-key-input').value })
    });
    msg.textContent = res.message;
    $('#gemini-key-input').value = '';
    await refreshStatus();
  } catch (err) {
    msg.textContent = `Errore: ${err.message}`;
  }
});

async function saveDrivePathSetting(drivePath) {
  const msg = $('#drive-save-msg');
  try {
    const res = await api('/api/settings/drive', {
      method: 'POST',
      body: JSON.stringify({ drivePath })
    });
    if (msg) msg.textContent = res.message || 'Salvato.';
    renderDriveSettingsStatus(res.driveClient);
  } catch (err) {
    if (msg) msg.textContent = `Errore: ${err.message}`;
  }
}

$('#drive-settings-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveDrivePathSetting($('#drive-path-input')?.value || '');
});

$('#drive-preset-z-btn')?.addEventListener('click', () => {
  const inp = $('#drive-path-input');
  if (inp) inp.value = 'Z:';
  saveDrivePathSetting('Z:');
});

$('#drive-reset-auto-btn')?.addEventListener('click', () => {
  const inp = $('#drive-path-input');
  if (inp) inp.value = '';
  saveDrivePathSetting('');
});

$('#drive-browser-pick-btn')?.addEventListener('click', async () => {
  const msg = $('#drive-save-msg');
  try {
    if (typeof pickLocalDriveClientFolder !== 'function') {
      throw new Error('Funzione collegamento browser non disponibile.');
    }
    await pickLocalDriveClientFolder();
    if (msg) msg.textContent = '✅ Cartella _Client collegata in questo browser!';
  } catch (err) {
    if (msg) msg.textContent = `⚠️ ${err.message || 'Operazione annullata'}`;
  }
});

// Check existing session on load
(async () => {
  try {
    const me = await api('/api/auth/me');
    if (me.ok && me.user) {
      await enterApp(me.user);
    }
  } catch {}
})();

// ============================================================================
// PILLAR SUITE: VIEW SWITCHING, MARGINALITA, RAPPORTINI, LISTINI, SCADENZE
// ============================================================================

function fmtEur(v) {
  if (v === null && state?.user && state.user.role !== 'ADMIN') return '—';
  const n = Number(v) || 0;
  return '€ ' + n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtNumIt(v, decimals = 0) {
  const n = Number(v) || 0;
  return n.toLocaleString('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function fmtDateIt(v) {
  const s = String(v || '').trim();
  if (!s || s === '-') return '-';
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return s;
}

function activateDepartmentForView(view) {
  const nav = document.querySelector('.view-nav');
  if (!nav) return;
  const activeBtn = nav.querySelector(`.view-btn[data-view="${view}"]`);
  const activeGrp = activeBtn?.closest('.dept-group');
  const dept = activeGrp?.dataset.dept || 'ai';
  nav.querySelectorAll('.dept-group').forEach(g => g.classList.toggle('dept-active', g.dataset.dept === dept));
  nav.querySelectorAll('.dept-tab').forEach(t => t.classList.toggle('active', t.dataset.dept === dept));
}

function syncNavDeptDropdown(view) {
  const sel = $('#nav-dept-dropdown');
  if (sel && sel.value !== view) {
    sel.value = view;
  }
}

function initDepartmentTabs() {
  const nav = document.querySelector('.view-nav');
  if (!nav) return;

  // Popola la tendina compatta a fianco di Hub AI
  const dd = $('#nav-dept-dropdown');
  if (dd) {
    dd.innerHTML = '';
    nav.querySelectorAll('.dept-group').forEach(grp => {
      const label = grp.querySelector('.dept-label')?.textContent?.trim() || grp.dataset.dept;
      const og = document.createElement('optgroup');
      og.label = label;
      grp.querySelectorAll('.view-btn').forEach(btn => {
        if (btn.classList.contains('hidden')) return;
        const opt = document.createElement('option');
        opt.value = btn.dataset.view;
        opt.textContent = btn.textContent.replace(/\s+\d+$/, '').trim();
        og.appendChild(opt);
      });
      if (og.children.length > 0) dd.appendChild(og);
    });
    if (!dd.dataset.bound) {
      dd.dataset.bound = '1';
      dd.addEventListener('change', () => {
        if (dd.value) switchView(dd.value);
      });
    }
    syncNavDeptDropdown(state.activeView || 'ai');
  }

  // Barra reparti collassata di default (apribile a richiesta con ☰ Viste)
  const navCollapsed = localStorage.getItem('ai_hub_viewnav_collapsed') !== '0';
  nav.classList.toggle('nav-collapsed', navCollapsed);
  document.body.classList.toggle('nav-is-collapsed', navCollapsed);
  const toggleNavBtn = $('#btn-toggle-viewnav');
  if (toggleNavBtn && !toggleNavBtn.dataset.bound) {
    toggleNavBtn.dataset.bound = '1';
    toggleNavBtn.classList.toggle('active', !navCollapsed);
    toggleNavBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = !nav.classList.contains('nav-collapsed');
      nav.classList.toggle('nav-collapsed', next);
      document.body.classList.toggle('nav-is-collapsed', next);
      toggleNavBtn.classList.toggle('active', !next);
      localStorage.setItem('ai_hub_viewnav_collapsed', next ? '1' : '0');
    });
  }

  if (nav.querySelector('.dept-tabs')) return;
  const tabsWrap = document.createElement('div');
  tabsWrap.className = 'dept-tabs';
  nav.querySelectorAll('.dept-group').forEach(grp => {
    const dept = grp.dataset.dept;
    const label = grp.querySelector('.dept-label')?.textContent?.trim() || dept;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'dept-tab';
    tab.dataset.dept = dept;
    tab.textContent = label;
    tab.addEventListener('click', () => {
      nav.querySelectorAll('.dept-group').forEach(g => g.classList.toggle('dept-active', g.dataset.dept === dept));
      nav.querySelectorAll('.dept-tab').forEach(t => t.classList.toggle('active', t.dataset.dept === dept));
      const firstVisible = Array.from(grp.querySelectorAll('.view-btn')).find(b => !b.classList.contains('hidden'));
      if (firstVisible && firstVisible.dataset.view) {
        switchView(firstVisible.dataset.view);
      }
    });
    tabsWrap.appendChild(tab);
  });
  nav.prepend(tabsWrap);
  activateDepartmentForView(state.activeView || 'ai');
}

const VIEW_LABELS = {
  ai: '🤖 Assistente AI',
  'ciclo-commessa': '🔄 Ciclo Commessa',
  tickets: '🎫 Ticket Interni',
  'cruscotto-op': '🚦 Cruscotto Operativo',
  'magazzino-listini': '🏷️ Magazzino & Listini',
  'rimanenze-resi': '🗄️ Rimanenze & Resi',
  'calendario-pose': '📅 Calendario Pose',
  rapportini: '🛠️ Rapportini & Posa',
  scadenze: '🛡️ Scadenze & Sicurezza',
  'storico-ai': '💶 Fatturazione & Storico AI',
  'bilancio-commesse': '⚖️ Bilancio & Competenza',
  'commercialista-rimanenze': '📋 Rimanenze Commercialista',
  inventario: '📦 Inventario Bilancio',
  marginalita: '📊 Marginalità & Cash Flow',
  'genesy-stats': '📈 Statistiche Genesy',
  'gestione-commesse': '📋 Gestione Commesse'
};

if (!Array.isArray(state.openTabs)) state.openTabs = [];

function ensureOpenTabsBar() {
  let bar = document.getElementById('open-views-tabs');
  if (bar) return bar;
  const anchor = document.getElementById('view-ai');
  if (!anchor || !anchor.parentElement) return null;
  bar = document.createElement('div');
  bar.id = 'open-views-tabs';
  bar.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 14px;border-bottom:1px solid var(--border,rgba(148,163,184,0.22));background:rgba(15,23,42,0.35)';
  anchor.parentElement.insertBefore(bar, anchor);
  return bar;
}

function renderOpenTabsBar() {
  const bar = ensureOpenTabsBar();
  if (!bar) return;
  if (!state.openTabs.length) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = '';
  for (const v of state.openTabs) {
    const isAct = v === state.activeView;
    const chip = document.createElement('div');
    chip.style.cssText = isAct
      ? 'display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;background:rgba(34,197,94,0.18);border:1px solid #22c55e;color:#f8fafc'
      : 'display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:8px;font-size:12px;cursor:pointer;background:rgba(30,41,59,0.7);border:1px solid rgba(148,163,184,0.25);color:#cbd5e1';
    const lbl = document.createElement('span');
    lbl.textContent = VIEW_LABELS[v] || v;
    lbl.addEventListener('click', () => switchView(v));
    chip.appendChild(lbl);

    const ext = document.createElement('a');
    ext.href = `?view=${encodeURIComponent(v)}`;
    ext.target = '_blank';
    ext.rel = 'noopener';
    ext.textContent = '↗';
    ext.title = 'Apri questa vista in una nuova scheda del browser';
    ext.style.cssText = 'font-size:11px;opacity:0.65;color:inherit;text-decoration:none;padding:0 2px';
    ext.addEventListener('click', e => e.stopPropagation());
    chip.appendChild(ext);

    if (state.openTabs.length > 1) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.title = 'Chiudi scheda';
      closeBtn.style.cssText = 'background:transparent;border:none;color:inherit;opacity:0.75;cursor:pointer;font-size:14px;line-height:1;padding:0 2px';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = state.openTabs.indexOf(v);
        if (idx >= 0) state.openTabs.splice(idx, 1);
        state.loadedViews.delete(v);
        if (state.activeView === v) {
          const nextView = state.openTabs[Math.max(0, idx - 1)] || state.openTabs[0] || 'ai';
          switchView(nextView);
        } else {
          renderOpenTabsBar();
        }
      });
      chip.appendChild(closeBtn);
    }
    bar.appendChild(chip);
  }
}

function switchView(view) {
  if (state.activeView) {
    state.viewScroll[state.activeView] = window.scrollY || 0;
  }
  state.activeView = view;
  if (!state.openTabs.includes(view)) {
    state.openTabs.push(view);
  }
  renderOpenTabsBar();
  document.querySelectorAll('.view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  activateDepartmentForView(view);
  syncNavDeptDropdown(view);
  document.querySelectorAll('.mobile-nav-btn[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#view-ai').classList.toggle('hidden', view !== 'ai');
  $('#view-marginalita').classList.toggle('hidden', view !== 'marginalita');
  $('#view-genesy-stats').classList.toggle('hidden', view !== 'genesy-stats');
  $('#kpi-bar')?.classList.toggle('hidden', view === 'genesy-stats');
  $('#view-gestione-commesse')?.classList.toggle('hidden', view !== 'gestione-commesse');
  $('#view-calendario-pose').classList.toggle('hidden', view !== 'calendario-pose');
  $('#view-rapportini').classList.toggle('hidden', view !== 'rapportini');
  $('#view-scadenze').classList.toggle('hidden', view !== 'scadenze');
  $('#view-storico-ai').classList.toggle('hidden', view !== 'storico-ai');
  $('#view-inventario').classList.toggle('hidden', view !== 'inventario');
  $('#view-rimanenze-resi')?.classList.toggle('hidden', view !== 'rimanenze-resi');
  $('#view-bilancio-commesse')?.classList.toggle('hidden', view !== 'bilancio-commesse');
  $('#view-commercialista-rimanenze')?.classList.toggle('hidden', view !== 'commercialista-rimanenze');
  $('#view-magazzino-listini').classList.toggle('hidden', view !== 'magazzino-listini');
  $('#view-ciclo-commessa').classList.toggle('hidden', view !== 'ciclo-commessa');
  $('#view-cruscotto-op').classList.toggle('hidden', view !== 'cruscotto-op');
  $('#view-tickets')?.classList.toggle('hidden', view !== 'tickets');

  const firstLoad = !state.loadedViews.has(view);
  if (firstLoad) {
    state.loadedViews.add(view);
    if (view === 'ai') { loadKpis(); loadExplorer(); }
    if (view === 'marginalita') loadMarginalita();
    if (view === 'genesy-stats') loadGenesyStats();
    if (view === 'gestione-commesse') loadGestioneCommesse();
    if (view === 'calendario-pose') loadCalendarioPose();
    if (view === 'rapportini') loadRapportiniAndListini();
    if (view === 'scadenze') loadScadenze();
    if (view === 'storico-ai') loadStoricoAiView();
    if (view === 'inventario') loadInventarioBilancio(false);
    if (view === 'rimanenze-resi') loadRimanenzeResi();
    if (view === 'bilancio-commesse') loadBilancioCompetenza();
    if (view === 'commercialista-rimanenze') loadCommercialistaRimanenze(false);
    if (view === 'magazzino-listini') loadMagazzinoListini();
    if (view === 'ciclo-commessa') loadCicloCommessa();
    if (view === 'cruscotto-op') loadCruscottoOperativo();
    if (view === 'tickets') loadTicketsView();
  }

  requestAnimationFrame(() => {
    window.scrollTo(0, state.viewScroll[view] || 0);
  });
}

document.querySelectorAll('.view-btn').forEach(btn => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

async function loadMarginalita() {
  const q = $('#marg-search').value.trim();
  const scope = $('#marg-scope')?.value || 'all';
  const tbody = $('#marg-tbody');
  tbody.innerHTML = '<tr><td colspan="9">Calcolo marginalità in corso...</td></tr>';
  try {
    const data = await api(`/api/hub/marginalita?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}&limit=60`);
    const s = data.summary || {};
    const assocSum = s.associazioni_summary || {};
    const hasPendingVerify = Number(s.totale_costi_da_verificare || 0) > 0 || Number(assocSum.associazioni_da_verificare || 0) > 0;
    const margLabel = hasPendingVerify ? 'Margine (Provvisorio · Da Certificare)' : 'Margine Totale';
    $('#marg-summary').innerHTML = `
      <div class="sum-card"><div class="sum-label">Ricavi Previsti (Genesy)</div><div class="sum-val">${fmtEur(s.totale_ricavi)}</div></div>
      <div class="sum-card"><div class="sum-label">Fatturato Certo (Giobby)</div><div class="sum-val">${fmtEur(s.totale_fatturato_ftv)}</div></div>
      <div class="sum-card"><div class="sum-label">Costi Documentati</div><div class="sum-val">${fmtEur(s.totale_costi_documentati)}</div></div>
      <div class="sum-card"><div class="sum-label">Impegni OF</div><div class="sum-val">${fmtEur(s.totale_impegni_of)}</div></div>
      <div class="sum-card"><div class="sum-label">Costi Stimati (DDT/Listino)</div><div class="sum-val">${fmtEur(s.totale_costi_stimati)}</div></div>
      <div class="sum-card"><div class="sum-label">Costi Manuali</div><div class="sum-val">${fmtEur(s.totale_costi_manuali)}</div></div>
      <div class="sum-card"><div class="sum-label">Da Verificare (${assocSum.associazioni_da_verificare || 0} prop.)</div><div class="sum-val badge-warn">${fmtEur(s.totale_costi_da_verificare)}</div></div>
      <div class="sum-card"><div class="sum-label">${margLabel}</div><div class="sum-val ${hasPendingVerify ? 'badge-warn' : 'badge-ok'}">${fmtEur(s.totale_margine)}</div></div>
    `;
    if (!data.cantieri || data.cantieri.length === 0) {
      tbody.innerHTML = '<tr><td colspan="11">Nessun cantiere trovato.</td></tr>';
      return;
    }
    tbody.innerHTML = '';
    for (const c of data.cantieri) {
      const tr = document.createElement('tr');
      const pctStr = c.margine_pct !== null ? ` (${c.margine_pct}%)` : '';
      const cls = c.margine_euro >= 0 ? 'badge-ok' : 'badge-err';
      const mergedCount = (c.merged_children || []).length;
      const mergedBadge = mergedCount > 0 ? ` <span class="pill" title="Accorpati ${mergedCount} ordini dello stesso cliente" style="font-size:11px;padding:1px 6px">🔗 +${mergedCount}</span>` : '';
      const statoPosaLabel = String(c.stato_sal || '').trim().toUpperCase() === 'STORICO' ? 'Posa chiusa' : (c.stato_sal || '-');
      tr.innerHTML = `
        <td><strong>${escapeHtml(c.titolo)}</strong>${c.codice ? ` <code style="margin-left:4px">${escapeHtml(c.codice)}</code>` : ''}${mergedBadge}</td>
        <td><code>${escapeHtml(c.codice || '-')}</code></td>
        <td>${escapeHtml(statoPosaLabel)}</td>
        <td>${fmtEur(c.ricavo_previsto)}</td>
        <td>${fmtEur(c.costo_materiali_of)}${c.fonte_costo_materiali && c.fonte_costo_materiali !== 'N/D' ? ` <span class="muted-small">(${escapeHtml(c.fonte_costo_materiali)})</span>` : ''}</td>
        <td><strong>${fmtEur(c.costo_materiali_ddt)}</strong> <span class="muted-small">(${c.docs_count?.DDT || 0} DDT)</span></td>
        <td>${fmtEur(c.costo_posa_interno)}</td>
        <td>${fmtEur(c.costo_posa_artigiani)}</td>
        <td class="${cls}"><strong>${fmtEur(c.margine_euro)}</strong>${escapeHtml(pctStr)}</td>
        <td>${fmtEur(c.fatturato_ftv)}${renderBillingBadge(c.stato_fatturazione, { inline: true })}</td>
        <td><button class="btn-ghost btn-detail" type="button" style="padding:3px 8px">🔍 Esplora</button></td>
      `;
      tr.querySelector('.btn-detail').addEventListener('click', (ev) => {
        ev.stopPropagation();
        openMarginalitaDetail(c);
      });
      tbody.appendChild(tr);
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="11" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function downloadCsvWithAuth(url, fallbackName) {
  const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`Errore export (${res.status})`);
  const blob = await res.blob();
  const disp = res.headers.get('Content-Disposition') || '';
  const m = disp.match(/filename="([^"]+)"/i);
  const filename = m ? m[1] : fallbackName;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

async function runMarginalitaFtaSearch(c) {
  const inp = $('#fta-search-input');
  const box = $('#fta-search-results');
  if (!inp || !box) return;
  const q = inp.value.trim();
  if (!q) {
    box.innerHTML = '<div class="muted-small">Inserisci un numero fattura, fornitore o cliente.</div>';
    return;
  }
  box.innerHTML = '<div class="muted-small">Ricerca fatture di acquisto su Giobby...</div>';
  try {
    const res = await api(`/api/hub/cantiere-economico/search-fta?q=${encodeURIComponent(q)}`);
    const invoices = res.invoices || [];
    if (invoices.length === 0) {
      box.innerHTML = '<div class="muted-small">Nessuna fattura di acquisto trovata.</div>';
      return;
    }
    box.innerHTML = invoices.map((inv, idx) => {
      const rowsHtml = (inv.rows || []).map((r, rIdx) => {
        const amt = Number(r.total ?? (r.unit_price_net && r.qty ? r.unit_price_net * r.qty : 0)) || 0;
        const unitP = Number(r.unit_price_net ?? r.unit_price ?? 0) || 0;
        return `
          <tr>
            <td style="font-size:11px"><code>${escapeHtml(r.item_code || '-')}</code></td>
            <td style="font-size:12px">${escapeHtml(r.description || '')}</td>
            <td style="font-size:12px;text-align:right">${r.qty !== null && r.qty !== undefined ? `${escapeHtml(String(r.qty))} ${escapeHtml(r.uom || '')}` : '-'}</td>
            <td style="font-size:12px;text-align:right">${unitP > 0 ? fmtEur(unitP) : '-'}</td>
            <td style="font-size:12px;text-align:right"><b>${amt > 0 ? fmtEur(amt) : '-'}</b></td>
            <td style="text-align:right">
              <button type="button" class="btn-primary btn-reconcile-fta-row" data-inv="${idx}" data-row="${rIdx}" style="padding:2px 8px;font-size:11px">+ Riconcilia</button>
            </td>
          </tr>
        `;
      }).join('');
      return `
        <div style="border:1px solid var(--border);border-radius:6px;padding:8px;margin-bottom:8px;background:var(--surface);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
            <span style="font-size:12.5px">
              <b>FTA ${escapeHtml(inv.doc_number)}</b> del ${escapeHtml(fmtDateIt(inv.doc_date))} · <b>${escapeHtml(inv.company_name)}</b> · Totale: <b>${fmtEur(inv.total_amount)}</b>
              ${inv.giobby_url ? `<a href="${escapeHtml(inv.giobby_url)}" target="_blank" rel="noopener noreferrer" style="margin-left:6px">🔗 Giobby</a>` : ''}
            </span>
            <button type="button" class="btn-ghost btn-reconcile-fta-total" data-inv="${idx}" style="padding:3px 8px;font-size:11px">+ Riconcilia Totale (${fmtEur(inv.total_amount)})</button>
          </div>
          ${rowsHtml ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Cod.</th><th>Descrizione</th><th style="text-align:right">Q.tà</th><th style="text-align:right">Unit.</th><th style="text-align:right">Totale</th><th></th></tr></thead><tbody>${rowsHtml}</tbody></table></div>` : ''}
        </div>
      `;
    }).join('');

    const reconcileEntry = async (inv, description, amount) => {
      try {
        const updated = await api('/api/hub/cantiere-economico/manual-entry', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            side: 'acquisto',
            tipo: 'FTA Riconciliata',
            doc_number: inv.doc_number,
            doc_date: inv.doc_date,
            partner: inv.company_name,
            description,
            amount,
            giobby_url: inv.giobby_url || '',
            live_fta: true
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    };

    box.querySelectorAll('.btn-reconcile-fta-row').forEach(btn => {
      btn.addEventListener('click', () => {
        const inv = invoices[Number(btn.dataset.inv)];
        const row = inv?.rows?.[Number(btn.dataset.row)];
        if (!inv || !row) return;
        const amt = Number(row.total ?? (row.unit_price_net && row.qty ? row.unit_price_net * row.qty : 0)) || 0;
        reconcileEntry(inv, row.description || `FTA ${inv.doc_number}`, amt);
      });
    });

    box.querySelectorAll('.btn-reconcile-fta-total').forEach(btn => {
      btn.addEventListener('click', () => {
        const inv = invoices[Number(btn.dataset.inv)];
        if (!inv) return;
        reconcileEntry(inv, `Fattura FTA ${inv.doc_number} (${inv.company_name})`, Number(inv.total_amount) || 0);
      });
    });
  } catch (err) {
    box.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

async function openMarginalitaDetail(c) {
  $('#marg-detail-title').textContent = `${c.titolo} ${c.codice ? `[${c.codice}]` : ''}`;
  $('#marg-detail-body').innerHTML = '<div class="loading">Caricamento griglie Acquisti / Vendite e FTA Giobby...</div>';
  $('#modal-marg-detail').classList.remove('hidden');

  try {
    const detail = await api(`/api/hub/cantiere-economico?id=${encodeURIComponent(c.id)}&live_fta=1`);
    renderCantiereEconomicModal(detail);
  } catch (err) {
    const ftaExtras = detail.fta_extra_suggestions || [];
  const ddtWarehouse = detail.ddt_warehouse_suggestions || [];
  const ftaExtrasHtml = (ftaExtras.length > 0 || ddtWarehouse.length > 0) ? `
    <div style="background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.3);border-radius:8px;padding:8px 10px;margin:8px 0 10px">
      ${ddtWarehouse.length > 0 ? `
        <div class="muted-small" style="margin-bottom:6px">📦 <b>Materiale prelevato da magazzino (DDT) non coperto da FTA:</b></div>
        <div style="display:flex;flex-direction:column;gap:5px;${ftaExtras.length > 0 ? 'margin-bottom:8px' : ''}">
          ${ddtWarehouse.map((dw, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">
              <span><code>${escapeHtml(dw.doc_number)}</code> <b>${escapeHtml(dw.description)}</b> · ${escapeHtml(dw.source)} — <strong>${fmtEur(dw.amount)}</strong></span>
              <button class="btn-primary btn-add-ddt-wh" data-idx="${idx}" type="button" style="padding:3px 9px;font-size:11px">+ Aggiungi ai costi</button>
            </div>
          `).join('')}
        </div>
      ` : ''}
      ${ftaExtras.length > 0 ? `
        <div class="muted-small" style="margin-bottom:6px">💡 <b>Voci extra rilevate nelle FTA collegate</b> (es. trasporto, spese accessorie):</div>
        <div style="display:flex;flex-direction:column;gap:5px">
          ${ftaExtras.map((ex, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">
              <span><code>FTA ${escapeHtml(ex.doc_number)}</code> <b>${escapeHtml(ex.description)}</b> · ${escapeHtml(ex.partner || '-')} — <strong>${fmtEur(ex.amount)}</strong></span>
              <button class="btn-primary btn-add-fta-extra" data-idx="${idx}" type="button" style="padding:3px 9px;font-size:11px">+ Aggiungi ai costi</button>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  ` : '';

  $('#marg-detail-body').innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

function renderCantiereEconomicModal(detail) {
  const c = detail.cantiere;
  const vendite = detail.vendite || [];
  const acquisti = detail.acquisti || [];
  const ddts = detail.ddt_dettaglio || [];

  const isLogisticaTipo = (t) => ['OC', 'OF', 'DDT'].includes(String(t || '').toUpperCase().trim());
  const venditeFatture = vendite.filter(v => !isLogisticaTipo(v.tipo));
  const acquistiCosti = acquisti.filter(a => !isLogisticaTipo(a.tipo));
  const logisticaDocs = [
    ...vendite.filter(v => isLogisticaTipo(v.tipo)).map(v => ({ ...v, direzione: 'Cliente' })),
    ...acquisti.filter(a => isLogisticaTipo(a.tipo)).map(a => ({ ...a, direzione: 'Fornitore / Magazzino' }))
  ].sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));

  const totVenditeRealizzate = venditeFatture
    .filter(v => v.counts_in_realized)
    .reduce((s, v) => s + (Number(v.amount) || 0), 0);
  const totAcquistiGriglia = acquistiCosti.reduce((s, a) => s + (Number(a.amount) || 0), 0);

  const venditeRows = venditeFatture.map(v => `
    <tr class="${v.is_dubbio ? 'row-warn' : ''}">
      <td><span class="pill">${escapeHtml(v.tipo)}</span></td>
      <td>${escapeHtml(v.doc_number || '-')}</td>
      <td>${escapeHtml(fmtDateIt(v.doc_date))}</td>
      <td>${escapeHtml(v.description || '-')}</td>
      <td><strong>${fmtEur(v.amount)}</strong>${v.counts_in_realized ? '' : ' <span class="muted-small">(non sommato)</span>'}</td>
      <td>${v.giobby_url ? `<a href="${escapeHtml(v.giobby_url)}" target="_blank" rel="noopener noreferrer">Giobby ↗</a>` : '<span class="muted-small">-</span>'}</td>
      <td class="col-ext">${escapeHtml(v.partner || '-')}</td>
      <td class="col-ext muted-small">${escapeHtml(v.status || '-')}</td>
      <td class="col-ext muted-small">${escapeHtml(v.source || '')}</td>
      <td class="col-ext">${v.is_manual
        ? `<button class="btn-ghost btn-del-man" data-id="${escapeHtml(v.id)}" type="button" style="padding:2px 6px" title="Elimina voce manuale">✕</button>`
        : (v.id ? `<button class="btn-ghost btn-exclude-doc" data-id="${escapeHtml(v.id)}" data-label="${escapeHtml(`${v.tipo} ${v.doc_number || ''}`)}" type="button" style="padding:2px 6px" title="Escludi refuso da questo cantiere">✕</button>` : '')}</td>
    </tr>
  `).join('');

  const acquistiRows = acquistiCosti.map(a => `
    <tr>
      <td><span class="pill">${escapeHtml(a.tipo)}</span></td>
      <td>${escapeHtml(a.doc_number || '-')}</td>
      <td>${escapeHtml(fmtDateIt(a.doc_date))}</td>
      <td>${escapeHtml(a.description || '-')}</td>
      <td><strong>${fmtEur(a.amount)}</strong></td>
      <td>${a.giobby_url ? `<a href="${escapeHtml(a.giobby_url)}" target="_blank" rel="noopener noreferrer">Giobby ↗</a>` : '<span class="muted-small">-</span>'}</td>
      <td class="col-ext">${escapeHtml(a.partner || '-')}</td>
      <td class="col-ext muted-small">${escapeHtml(a.source || '')}</td>
      <td class="col-ext">${a.is_manual
        ? `<button class="btn-ghost btn-del-man" data-id="${escapeHtml(a.id)}" type="button" style="padding:2px 6px" title="Elimina voce manuale">✕</button>`
        : (a.id ? `<button class="btn-ghost btn-exclude-doc" data-id="${escapeHtml(a.id)}" data-label="${escapeHtml(`${a.tipo} ${a.doc_number || ''}`)}" type="button" style="padding:2px 6px" title="Escludi refuso da questo cantiere">✕</button>` : '')}</td>
    </tr>
  `).join('');

  const logisticaRows = logisticaDocs.map(l => `
    <tr>
      <td><span class="pill">${escapeHtml(l.tipo)}</span></td>
      <td>${fmtDocLink(l.doc_number, l.giobby_url)}</td>
      <td>${escapeHtml(fmtDateIt(l.doc_date))}</td>
      <td>${escapeHtml(l.partner || '-')}</td>
      <td>${escapeHtml(l.description || '-')}</td>
      <td class="muted-small">${escapeHtml(l.status || '-')}</td>
      <td class="muted-small">${escapeHtml(l.direzione || '')}</td>
      <td>${l.id ? `<button class="btn-ghost btn-exclude-doc" data-id="${escapeHtml(l.id)}" data-label="${escapeHtml(`${l.tipo} ${l.doc_number || ''}`)}" type="button" style="padding:2px 6px" title="Escludi refuso da questo cantiere">✕</button>` : ''}</td>
    </tr>
  `).join('');

  const ddtHtml = ddts.length === 0
    ? '<p class="muted-small">Nessun DDT collegato a questo cantiere.</p>'
    : ddts.map(d => {
      const righe = (d.rows || []).map(r => {
        const isMissing = !r.unit_price || r.unit_price <= 0;
        return `
          <tr>
            <td>${r.code ? `<code>${escapeHtml(r.code)}</code>` : '<span class="muted-small">-</span>'}</td>
            <td>${escapeHtml(r.description)}</td>
            <td>
              <div style="display:flex;gap:4px;align-items:center">
                <input class="inline-input ddt-qty-input"
                       type="number" step="0.01" min="0"
                       style="width:72px"
                       value="${r.qty}"
                       data-desc="${escapeHtml(r.description)}"
                       data-uom="${escapeHtml(r.uom || '')}" />
                <span class="muted-small">${escapeHtml(r.uom)}</span>
              </div>
            </td>
            <td>
              <div style="display:flex;gap:4px;align-items:center">
                <input class="inline-input ${isMissing ? 'missing' : ''} ddt-price-input"
                       type="number" step="0.01" min="0"
                       value="${r.unit_price > 0 ? r.unit_price : ''}"
                       placeholder="0.00"
                       data-doc="${escapeHtml(d.doc_number || '')}"
                       data-key="${escapeHtml(r.row_key || '')}" />
                <button class="btn-ghost btn-save-ddt-price" type="button" style="padding:3px 7px" title="Salva quantità e prezzo manuale">💾</button>
              </div>
            </td>
            <td><strong class="ddt-row-total" data-val="${Number(r.total) || 0}">${fmtEur(r.total)}</strong></td>
            <td class="muted-small">${escapeHtml(r.source)}</td>
            <td>${Number(r.total) > 0
              ? `<button class="btn-ghost btn-add-ddt-row-cost" type="button" style="padding:2px 7px;font-size:11px" title="Aggiungi questa riga DDT ai costi di acquisto" data-doc="${escapeHtml(d.doc_number || '')}" data-date="${escapeHtml(d.doc_date || '')}" data-desc="${escapeHtml(`${r.description} (${r.qty} ${r.uom || ''})`.trim())}" data-amount="${Number(r.total)}">+ Costo</button>`
              : ''}</td>
          </tr>
        `;
      }).join('');
      return `
        <div class="ddt-block" style="margin-bottom:12px">
          <div><strong>DDT #${fmtDocLink(d.doc_number || '-', d.giobby_url)}</strong> (${escapeHtml(d.doc_date ? fmtDateIt(d.doc_date) : '')}) — <span class="muted-small">${escapeHtml(d.reference || '')} · Totale: <b class="ddt-doc-total">${fmtEur(d.total_estimated)}</b></span></div>
          <div class="table-wrap" style="margin-top:6px">
            <table class="data-table">
              <thead><tr><th>Codice</th><th>Articolo</th><th>Q.tà</th><th>Prezzo Unit. (€)</th><th>Totale</th><th>Fonte</th><th></th></tr></thead>
              <tbody>${righe || '<tr><td colspan="7">Nessuna riga con quantità</td></tr>'}</tbody>
            </table>
          </div>
        </div>
      `;
    }).join('');

  const guadReal = Number(c.guadagno_realizzato ?? 0);
  const guadClass = guadReal >= 0 ? 'badge-ok' : 'badge-err';
  const codiciLabel = (c.codici_accorpati && c.codici_accorpati.length > 1)
    ? c.codici_accorpati.join(' + ')
    : (c.codice || '');
  $('#marg-detail-title').textContent = `${c.titolo} ${codiciLabel ? `[${codiciLabel}]` : ''}`;

  const excludedCount = (detail.excluded_docs || []).length;
  const excludedHtml = excludedCount > 0
    ? `<div class="muted-small" style="margin-bottom:10px">🚫 <b>${excludedCount}</b> refuso/i escluso/i da questo cantiere <button id="btn-restore-excluded" class="btn-ghost" type="button" style="padding:2px 8px;margin-left:6px">Ripristina tutti</button></div>`
    : '';
  const mergedChildren = c.merged_children || [];
  const candidates = c.same_client_candidates || [];
  const mergeHtml = (mergedChildren.length > 0 || candidates.length > 0) ? `
    <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.09);border-radius:8px;padding:8px 10px;margin-bottom:12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between">
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <span class="muted-small">🔗 Ordini accorpati:</span>
        ${mergedChildren.length > 0
          ? mergedChildren.map(ch => `
              <span class="pill" style="display:inline-flex;align-items:center;gap:5px">
                <code>${escapeHtml(ch.codice || ch.id)}</code> ${escapeHtml(ch.titolo)} (${fmtEur(ch.ricavo_previsto)})
                <button class="btn-ghost btn-unmerge-commessa" data-child="${escapeHtml(ch.id)}" type="button" title="Separa ordine" style="padding:0 4px;line-height:1">✕</button>
              </span>
            `).join('')
          : '<span class="muted-small">nessuno</span>'}
      </div>
      ${candidates.length > 0 ? `
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <select id="sel-merge-child" style="max-width:280px">
            <option value="">+ Accorpa ordine dello stesso cliente (${candidates.length})...</option>
            ${candidates.map(cand => `<option value="${escapeHtml(cand.id)}">[${escapeHtml(cand.codice || '-')}] ${escapeHtml(cand.titolo)} — ${fmtEur(cand.ricavo_previsto)}${cand.is_storico ? ' (Storico)' : ''}</option>`).join('')}
          </select>
          <button id="btn-merge-commessa" class="btn-primary" type="button" style="padding:4px 10px">Accorpa</button>
        </div>
      ` : ''}
    </div>
  ` : '';

  const ftaExtras = detail.fta_extra_suggestions || [];
  const ddtWarehouse = detail.ddt_warehouse_suggestions || [];
  const ftaExtrasHtml = (ftaExtras.length > 0 || ddtWarehouse.length > 0) ? `
    <div style="background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.3);border-radius:8px;padding:8px 10px;margin:8px 0 10px">
      ${ddtWarehouse.length > 0 ? `
        <div class="muted-small" style="margin-bottom:6px">📦 <b>Materiale prelevato da magazzino (DDT) non coperto da FTA:</b></div>
        <div style="display:flex;flex-direction:column;gap:5px;${ftaExtras.length > 0 ? 'margin-bottom:8px' : ''}">
          ${ddtWarehouse.map((dw, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">
              <span><code>${escapeHtml(dw.doc_number)}</code> <b>${escapeHtml(dw.description)}</b> · ${escapeHtml(dw.source)} — <strong>${fmtEur(dw.amount)}</strong></span>
              <button class="btn-primary btn-add-ddt-wh" data-idx="${idx}" type="button" style="padding:3px 9px;font-size:11px">+ Aggiungi ai costi</button>
            </div>
          `).join('')}
        </div>
      ` : ''}
      ${ftaExtras.length > 0 ? `
        <div class="muted-small" style="margin-bottom:6px">💡 <b>Voci extra rilevate nelle FTA collegate</b> (es. trasporto, spese accessorie):</div>
        <div style="display:flex;flex-direction:column;gap:5px">
          ${ftaExtras.map((ex, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">
              <span><code>FTA ${escapeHtml(ex.doc_number)}</code> <b>${escapeHtml(ex.description)}</b> · ${escapeHtml(ex.partner || '-')} — <strong>${fmtEur(ex.amount)}</strong></span>
              <button class="btn-primary btn-add-fta-extra" data-idx="${idx}" type="button" style="padding:3px 9px;font-size:11px">+ Aggiungi ai costi</button>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  ` : '';

  const ricavoPrevisto = Number(c.ricavo_previsto || 0);
  const fatturatoLordo = Number(c.fatturato_lordo ?? totVenditeRealizzate ?? 0);
  const fatturatoImponibile = c.fatturato_imponibile != null ? Number(c.fatturato_imponibile) : null;
  const fatturatoIva = c.fatturato_iva != null ? Number(c.fatturato_iva) : null;
  const fatturatoImponibileCompleto = c.fatturato_imponibile_completo !== false;
  const sf = c.stato_fatturazione || null;
  const incassatoEff = sf ? Number(sf.totale_incassato || 0) : null;
  const residuoIncassare = sf ? Number(sf.totale_da_incassare || 0) : null;
  const accontiMan = venditeFatture
    .filter(v => String(v.tipo || '').toLowerCase().includes('acconto'))
    .reduce((s, v) => s + (Number(v.amount) || 0), 0);
  const accontiDisplay = accontiMan > 0
    ? fmtEur(accontiMan)
    : (venditeFatture.length > 0 && sf?.stato_codice === 'FTV_SENZA_CODICE' ? 'Da verificare' : fmtEur(0));
  const saldiDisplay = sf?.stato_codice === 'SALDO_PAGATO' || sf?.stato_codice === 'SALDO_DA_INCASSARE'
    ? escapeHtml(sf.label)
    : (venditeFatture.length > 0 && sf?.stato_codice === 'FTV_SENZA_CODICE' ? 'Da verificare' : fmtEur(0));

  const costiMatDoc = Number(c.costi_documentati || 0);
  const costiMatStim = Number(c.costi_stimati || 0);
  const costiMagazzino = Number(c.costo_materiali_ddt || 0);
  const ordiniFornImpegni = Number(c.impegni_of ?? c.costo_materiali_of ?? 0);
  const costiPosaInt = Number(c.costo_posa_interno || 0);
  const costiPosaArt = Number(c.costo_posa_artigiani || 0);
  const costiPosaTot = costiPosaInt + costiPosaArt;
  const costiManuali = Number(c.costo_manuale || 0);
  const totaleCosti = Number(c.costo_totale || 0);
  const hasVerifiedCosts = totaleCosti > 0;
  const fornitoriIndividuati = detail.fornitori_individuati || [];
  const materialiCosti = detail.materiali_costi || [];

  const dubbieList = c.opzioni_dubbie || [];
  const hubAssocs = c.hub_doc_associations || [];
  const assocStato = c.associazioni_stato || {};
  const hasMissingCosts = materialiCosti.some(m => m.stato_costo === 'Mancante');
  const completezzaStato = (ricavoPrevisto > 0 && hasVerifiedCosts && !hasMissingCosts && fatturatoImponibileCompleto && dubbieList.length === 0 && Number(c.costi_da_verificare || 0) === 0)
    ? { label: 'Completa', cls: 'pill-ok' }
    : ((!hasVerifiedCosts && (fatturatoLordo > 0 || ricavoPrevisto > 0)) || (ricavoPrevisto === 0 && !hasVerifiedCosts))
      ? { label: 'Incompleta', cls: 'pill-warn' }
      : { label: 'Parziale', cls: 'pill-warn' };

  const marginePrevistoDisplay = ricavoPrevisto > 0 ? fmtEur(c.margine_euro) : 'Da verificare';
  const margineProvvisorioDisplay = !fatturatoImponibileCompleto
    ? 'Da verificare'
    : ((hasVerifiedCosts || (fatturatoImponibile || 0) > 0) && c.guadagno_realizzato != null && hasVerifiedCosts
      ? fmtEur(c.guadagno_realizzato)
      : 'Da verificare');
  const margineProvvisorioSub = !fatturatoImponibileCompleto
    ? 'Imponibile FTV incompleto (da verificare)'
    : (!hasVerifiedCosts && (fatturatoImponibile || 0) > 0
      ? 'Costi € 0,00: il fatturato netto non è margine'
      : (hasVerifiedCosts ? 'Fatturato netto IVA − Costi disponibili' : 'Nessun costo o ricavo verificato'));
  const isFatturazioneCompleta = ricavoPrevisto > 0
    ? ((fatturatoImponibile || 0) >= ricavoPrevisto * 0.95)
    : ((fatturatoImponibile || 0) > 0 && (sf?.stato_codice === 'SALDO_PAGATO' || sf?.stato_codice === 'FTV_DIRETTA_PAGATA' || sf?.stato_codice === 'GIA_IN_STORICO_AI'));
  const margineEffettivoDeterminabile = completezzaStato.label === 'Completa' && isFatturazioneCompleta && costiMatDoc > 0;
  const margineEffettivoDisplay = margineEffettivoDeterminabile && c.guadagno_realizzato != null
    ? fmtEur(c.guadagno_realizzato)
    : 'Non determinabile';
  const margineEffettivoSub = margineEffettivoDeterminabile
    ? 'Fatturazione e costi documentati completi (netto IVA)'
    : 'Richiede fatturazione completa e costi documentati';
  const saldoFinanziarioDisplay = incassatoEff != null
    ? `${fmtEur(incassatoEff)} incass. / Pag. N/D`
    : 'Non determinabile';
  const marginePctDisplay = (!hasVerifiedCosts || (ricavoPrevisto === 0 && (fatturatoImponibile || 0) === 0))
    ? 'Da verificare'
    : (ricavoPrevisto > 0 && c.margine_pct != null ? `${Number(c.margine_pct).toFixed(1)}%` : 'Da verificare');

  const statoCostoBadge = (st) => {
    if (st === 'Documentato' || st === 'Consuntivo') return `<span class="badge-ok">${escapeHtml(st)}</span>`;
    if (st === 'Impegnato' || st === 'Parziale DDT' || st === 'Consuntivo DDT') return `<span class="badge-warn">${escapeHtml(st)}</span>`;
    if (st === 'Stimato') return '<span class="pill" style="font-size:10.5px;padding:1px 6px">Stimato</span>';
    if (st === 'Non materiale') return '<span class="muted-small">Non materiale</span>';
    if (st === 'Manuale') return '<span class="muted-small">Manuale</span>';
    return '<span class="badge-err">Mancante</span>';
  };
  const attrKindLabel = (k) => {
    if (k === 'A') return 'A · Doc. commessa';
    if (k === 'C') return 'C · Magazzino';
    return 'B · Stima storica (non impegna fattura)';
  };
  const buildMatRowHtml = (mc, mIdx) => {
    const od = mc.origin_detail || {};
    const ddtRefs = mc.ddt_refs || [];
    const codePill = mc.internal_code ? `<code>${escapeHtml(mc.internal_code)}</code> ` : '';
    const qtyOcStr = mc.qty_oc != null
      ? `${escapeHtml(String(mc.qty_oc))} ${escapeHtml(mc.uom || '')}`.trim()
      : (mc.qty != null ? `${escapeHtml(String(mc.qty))} ${escapeHtml(mc.uom || '')} <span class="muted-small">(OC mancante)</span>`.trim() : '-');
    const qtySub = (mc.qty_genesy != null && Number(mc.qty_genesy) !== Number(mc.qty_oc))
      ? `<div class="muted-small" style="font-size:10px">Genesy: ${mc.qty_genesy}</div>`
      : '';
    const qtyDdtStr = Number(mc.qty_ddt || 0) !== 0
      ? `${escapeHtml(String(mc.qty_ddt))} ${escapeHtml(mc.uom || '')}`.trim()
      : '<span class="muted-small">0</span>';
    const costPrev = Number(mc.costo_preventivo || 0);
    const costAgg = Number(mc.costo_aggiornato ?? mc.costo_totale_imponibile ?? 0);
    const scost = Number(mc.scostamento || 0);
    const scostHtml = Math.abs(scost) >= 0.01
      ? `<span class="${scost > 0 ? 'badge-err' : 'badge-ok'}">${scost > 0 ? '+' : ''}${fmtEur(scost)}</span>`
      : '<span class="muted-small">€ 0,00</span>';
    const ddtDetailHtml = ddtRefs.length > 0
      ? `
        <div style="margin-top:8px;padding-top:6px;border-top:1px dashed var(--border)">
          <div class="muted-small" style="margin-bottom:4px"><b>🚚 DDT di uscita associati (${ddtRefs.length}) · Consuntivo maturato: ${fmtEur(mc.costo_consuntivo_maturato || 0)} · Prev. residuo: ${fmtEur(mc.costo_preventivo_residuo || 0)}</b></div>
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            ${ddtRefs.map(dr => `
              <span class="pill" style="font-size:11px">
                ${dr.giobby_url ? `<a href="${escapeHtml(dr.giobby_url)}" target="_blank" rel="noopener noreferrer">DDT ${escapeHtml(dr.doc_number || '-')} ↗</a>` : `DDT ${escapeHtml(dr.doc_number || '-')}`}
                ${dr.doc_date ? ` (${escapeHtml(fmtDateIt(dr.doc_date))})` : ''}:
                <b>${dr.qty} ${escapeHtml(dr.uom || '')}</b> · ${fmtEur(dr.total)}
              </span>
            `).join('')}
          </div>
        </div>
      `
      : `<div class="muted-small" style="margin-top:6px">Nessun DDT di uscita collegato a questa voce (mantenuto costo preventivo).</div>`;

    const whLinks = Array.isArray(mc.warehouse_links) ? mc.warehouse_links : [];
    const whTotal = whLinks.reduce((s, wi) => s + (Number(wi.qty || 0) * Number(wi.unit_price_net || 0)), 0);
    const qtyBasis = Number(mc.qty_oc || mc.qty_ddt || mc.qty || 1) || 1;
    const initTotalNet = mc.prezzo_unitario_netto != null ? Math.round(Number(mc.prezzo_unitario_netto) * qtyBasis * 100) / 100 : '';
    const whLinkedBoxHtml = `
      <div class="wh-linked-section" data-mat-idx="${mIdx}" style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border)">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px">
          <span class="muted-small"><b>📦 Articoli di magazzino associati (<span class="wh-linked-count">${whLinks.length}</span>) · Totale netto: <span class="wh-linked-total">${fmtEur(whTotal)}</span></b></span>
          <div style="display:flex;gap:6px;align-items:center">
            <button type="button" class="btn-primary btn-wh-save-links" data-mat-idx="${mIdx}" style="padding:3px 9px;font-size:11px;${whLinks.length === 0 ? 'display:none' : ''}">Salva e ricomprimi</button>
            ${whLinks.length > 0 && mc.alias_key ? `<button type="button" class="btn-ghost btn-wh-revoke-links" data-mat-idx="${mIdx}" data-alias-key="${escapeHtml(mc.alias_key)}" style="padding:3px 8px;font-size:11px">Revoca magazzino</button>` : ''}
          </div>
        </div>
        <div class="wh-linked-items-box" data-mat-idx="${mIdx}">
          ${whLinks.length > 0 ? `
            <table class="data-table scheda-table" style="margin-bottom:4px">
              <thead><tr><th>Codice</th><th>Descrizione</th><th>Mag.</th><th>Q.tà</th><th>UM</th><th>Prezzo netto</th><th>Subtotale</th><th>Origine / Fornitore</th><th></th></tr></thead>
              <tbody class="wh-linked-tbody">
                ${whLinks.map((wi, wIdx) => `
                  <tr class="wh-linked-row" data-widx="${wIdx}" data-code="${escapeHtml(wi.code || '')}" data-desc="${escapeHtml(wi.description || '')}" data-wh="${escapeHtml(wi.warehouse || '')}" data-price="${wi.unit_price_net != null ? Number(wi.unit_price_net) : ''}" data-origin="${escapeHtml(wi.price_origin || '')}" data-date="${escapeHtml(wi.price_date || '')}" data-sup="${escapeHtml(wi.supplier_name || '')}">
                    <td><code>${escapeHtml(wi.code || '-')}</code></td>
                    <td>${escapeHtml(wi.description || '-')}</td>
                    <td>${escapeHtml(wi.warehouse || '-')}</td>
                    <td><input type="number" step="0.01" min="0" class="wh-link-qty" value="${Number(wi.qty || 1)}" style="width:70px;padding:2px 5px;font-size:11px" /></td>
                    <td><input type="text" class="wh-link-uom" value="${escapeHtml(wi.uom || 'NR')}" style="width:52px;padding:2px 5px;font-size:11px" /></td>
                    <td>${wi.unit_price_net != null ? fmtEur(wi.unit_price_net) : '<span class="badge-err">Privo di costo</span>'}</td>
                    <td class="wh-link-sub"><b>${fmtEur(Number(wi.qty || 0) * Number(wi.unit_price_net || 0))}</b></td>
                    <td class="muted-small">${escapeHtml(wi.price_origin || '-')} ${wi.price_date ? `(${escapeHtml(wi.price_date)})` : ''}${wi.supplier_name ? ` · ${escapeHtml(wi.supplier_name)}` : ''}</td>
                    <td><button type="button" class="btn-ghost btn-wh-remove-item" style="padding:1px 6px;font-size:11px" title="Rimuovi articolo">✕</button></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          ` : '<div class="muted-small wh-empty-msg">Nessun articolo di magazzino associato. Cerca e clicca Associa per aggiungerne uno o più.</div>'}
        </div>
      </div>
    `;

    return `
      <tr class="mat-main-row">
        <td>
          <button type="button" class="btn-ghost btn-toggle-mat-row" data-mat-idx="${mIdx}" style="padding:1px 6px;font-size:11px;margin-right:4px" title="Espandi tracciabilità, DDT e valorizzazione">▸</button>
          ${codePill}${escapeHtml(mc.materiale || '-')}
          <div class="muted-small" style="font-size:10px;margin-left:24px">${escapeHtml(mc.fornitore || '-')}</div>
        </td>
        <td>${qtyOcStr}${qtySub}</td>
        <td>${qtyDdtStr}</td>
        <td>${mc.prezzo_unitario_netto != null ? fmtEur(mc.prezzo_unitario_netto) : '-'}</td>
        <td>${fmtEur(costPrev)}</td>
        <td><strong>${fmtEur(costAgg)}</strong>${mc.taxable_verified ? '' : ' <span class="muted-small">(stima)</span>'}</td>
        <td>${scostHtml}</td>
        <td>
          <div>${statoCostoBadge(mc.stato_costo)}</div>
          <div class="muted-small" style="font-size:10px">${mc.giobby_url ? `<a href="${escapeHtml(mc.giobby_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(mc.documento)} ↗</a>` : escapeHtml(mc.documento || '-')}</div>
        </td>
      </tr>
      <tr class="mat-detail-tr hidden" data-mat-idx="${mIdx}" data-qty-basis="${qtyBasis}">
        <td colspan="8" style="background:rgba(15,23,42,0.55);padding:10px 12px;font-size:11.5px">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin-bottom:8px">
            <div>
              <div class="muted-small"><b>Distinzione Codici &amp; Quantità</b></div>
              <div>Codice interno: <b>${escapeHtml(mc.internal_code || 'N/D')}</b> · Magazzino: <b>${escapeHtml(mc.warehouse_origin || '-')}</b></div>
              <div>Descr. interna: ${escapeHtml(mc.internal_desc || '-')}</div>
              ${mc.oc_desc ? `<div>Descr. OC Giobby: <b>${escapeHtml(mc.oc_desc)}</b></div>` : ''}
              <div>Q.tà Genesy: <b>${mc.qty_genesy ?? '-'}</b> · Q.tà OC: <b>${mc.qty_oc ?? 'Mancante'}</b> · Q.tà DDT: <b>${mc.qty_ddt ?? 0}</b> ${escapeHtml(mc.uom || '')}</div>
              <div>Prev. orig.: <b>${fmtEur(costPrev)}</b> · Cons. maturato: <b>${fmtEur(mc.costo_consuntivo_maturato || 0)}</b> · Prev. residuo: <b>${fmtEur(mc.costo_preventivo_residuo || 0)}</b></div>
            </div>
            <div>
              <div class="muted-small"><b>Origine Prezzo &amp; Tracciabilità</b> · <span class="muted-small">${escapeHtml(attrKindLabel(mc.attribution_kind))}</span></div>
              <div>Tipo fonte: <b>${escapeHtml(od.origin_type || 'Fonte originale non disponibile')}</b></div>
              <div>Fornitore: <b>${escapeHtml(od.supplier || mc.fornitore || '-')}</b> · Doc.: <b>${escapeHtml(od.doc_number || '-')}</b> ${od.doc_date ? `del ${escapeHtml(fmtDateIt(od.doc_date))}` : ''} ${od.ddt_ref ? `(DDT ${escapeHtml(od.ddt_ref)})` : ''}</div>
              <div>Cod. fornitore: <b>${escapeHtml(od.origin_code || '-')}</b> · Descr. fornitore: ${escapeHtml(od.origin_desc || '-')}</div>
              <div>Metodo: <b>${escapeHtml(od.match_method || '-')}</b> · Stato: <b>${escapeHtml(od.verification_status || '-')}</b> · UM: <b>${escapeHtml(od.uom || mc.uom || '-')}</b></div>
              ${od.giobby_url ? `<div><a href="${escapeHtml(od.giobby_url)}" target="_blank" rel="noopener noreferrer">🔗 Apri documento originale in Giobby ↗</a></div>` : ''}
              ${(od.author || od.reason) ? `<div class="muted-small">Autore: ${escapeHtml(od.author || '-')} · ${escapeHtml((od.updated_at || '').slice(0, 10))} · ${escapeHtml(od.reason || '')}</div>` : ''}
            </div>
          </div>
          ${ddtDetailHtml}
          ${whLinks.length > 0 ? `<div class="muted-small" style="margin-top:6px">📦 <b>Magazzino associato:</b> ${whLinks.length} articoli · Totale netto <b>${fmtEur(whTotal)}</b></div>` : ''}

          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding-top:8px;margin-top:8px;border-top:1px dashed var(--border)">
            <button type="button" class="btn-primary btn-row-mode" data-mat-idx="${mIdx}" data-mode="wh" style="padding:4px 10px;font-size:11.5px">📦 Cerca in magazzino</button>
            <button type="button" class="btn-primary btn-row-mode" data-mat-idx="${mIdx}" data-mode="purch" style="padding:4px 10px;font-size:11.5px">🧾 Cerca acquisti</button>
            <button type="button" class="btn-primary btn-row-mode" data-mat-idx="${mIdx}" data-mode="manual" style="padding:4px 10px;font-size:11.5px">✏️ Inserisci costo manuale</button>
            ${od.match_method === 'Corrispondenza confermata' && mc.alias_key ? `<button type="button" class="btn-ghost btn-revoke-mat-alias" data-alias-key="${escapeHtml(mc.alias_key)}" style="padding:3px 8px;font-size:11px;margin-left:auto">Revoca associazione</button>` : ''}
          </div>

          <div class="row-mode-panel hidden" data-mat-idx="${mIdx}" data-mode="wh" style="margin-top:8px;padding:8px;border:1px solid rgba(59,130,246,0.28);border-radius:6px;background:rgba(15,23,42,0.45)">
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              <select class="wh-search-warehouse" style="padding:3px 7px;font-size:11.5px">
                <option value="all">Tutti i magazzini</option>
                <option value="G26">G26 (Giacenza 26)</option>
                <option value="MPR">MPR</option>
                <option value="MB">MB</option>
                <option value="ITALWOOD">ITALWOOD</option>
              </select>
              <input type="text" class="wh-search-q" value="${escapeHtml((mc.oc_desc || mc.internal_desc || mc.materiale || '').slice(0, 80))}" placeholder="Codice, descrizione o singole parole..." style="flex:1;min-width:180px;padding:3px 7px;font-size:11.5px" />
              <button type="button" class="btn-primary btn-wh-search" data-mat-idx="${mIdx}" style="padding:3px 9px;font-size:11px">Cerca</button>
            </div>
            <div class="wh-search-results" data-mat-idx="${mIdx}" style="margin-top:6px"></div>
            ${whLinkedBoxHtml}
          </div>

          <div class="row-mode-panel hidden" data-mat-idx="${mIdx}" data-mode="purch" style="margin-top:8px;padding:8px;border:1px solid rgba(16,185,129,0.28);border-radius:6px;background:rgba(15,23,42,0.45)">
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              <input type="text" class="mat-cand-q" value="${escapeHtml((mc.oc_desc || mc.internal_desc || mc.materiale || '').slice(0, 80))}" placeholder="Articolo, codice fornitore o dimensioni..." style="flex:1;min-width:180px;padding:3px 7px;font-size:11.5px" />
              <input type="text" class="mat-cand-sup" value="${escapeHtml(od.supplier || (mc.fornitore !== 'Magazzino Interno' && mc.fornitore !== 'Da individuare' ? mc.fornitore : '') || '')}" placeholder="Fornitore (opz.)" style="width:155px;padding:3px 7px;font-size:11.5px" />
              <button type="button" class="btn-primary btn-search-mat-cand" data-mat-idx="${mIdx}" data-uom="${escapeHtml(mc.uom || '')}" style="padding:3px 9px;font-size:11px">Cerca acquisti</button>
            </div>
            <div class="mat-cand-results" data-mat-idx="${mIdx}" style="margin-top:6px"></div>
          </div>

          <div class="row-mode-panel hidden" data-mat-idx="${mIdx}" data-mode="manual" style="margin-top:8px;padding:8px;border:1px solid rgba(245,158,11,0.28);border-radius:6px;background:rgba(15,23,42,0.45)">
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              <label class="muted-small">Unit. netto € <input type="number" step="0.01" min="0" class="mat-edit-price" value="${mc.prezzo_unitario_netto != null ? mc.prezzo_unitario_netto : ''}" placeholder="0.00" style="width:92px;padding:3px 7px;font-size:11.5px" /></label>
              <label class="muted-small">oppure Totale netto € <input type="number" step="0.01" min="0" class="mat-edit-total" value="${initTotalNet}" placeholder="0.00" style="width:98px;padding:3px 7px;font-size:11.5px" /></label>
              <span class="badge-ok mat-manual-result" style="font-size:11px">Risultante: ${initTotalNet !== '' ? fmtEur(initTotalNet) : fmtEur(0)} (${qtyBasis} ${escapeHtml(mc.uom || 'NR')})</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px">
              <input type="text" class="mat-edit-sup" value="${escapeHtml(od.supplier || (mc.fornitore !== 'Magazzino Interno' && mc.fornitore !== 'Da individuare' ? mc.fornitore : '') || '')}" placeholder="Fornitore / Origine" style="width:165px;padding:3px 7px;font-size:11.5px" />
              <input type="text" class="mat-edit-reason" value="${escapeHtml(od.reason || '')}" placeholder="Motivazione (es. listino, preventivo fornitore)..." style="flex:1;min-width:160px;padding:3px 7px;font-size:11.5px" />
              <button type="button" class="btn-primary btn-save-mat-row" data-mat-idx="${mIdx}" style="padding:3px 9px;font-size:11px">Salva e ricomprimi</button>
            </div>
          </div>

          <details class="row-adv-details" style="margin-top:8px;padding-top:6px;border-top:1px dashed var(--border)">
            <summary class="muted-small" style="cursor:pointer">⚙️ <b>Dettagli avanzati</b> — Quote fatture cumulative e righe documento</summary>
            <div style="margin-top:6px">
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px">
                <input type="text" class="row-adv-sup" value="${escapeHtml(od.supplier || (mc.fornitore !== 'Magazzino Interno' && mc.fornitore !== 'Da individuare' ? mc.fornitore : '') || '')}" placeholder="Fornitore..." style="width:155px;padding:3px 7px;font-size:11.5px" />
                <input type="text" class="row-adv-q" value="${escapeHtml(od.doc_number || (mc.oc_desc || mc.materiale || '').slice(0, 40))}" placeholder="N° fattura/doc o articolo..." style="flex:1;min-width:160px;padding:3px 7px;font-size:11.5px" />
                <select class="row-adv-dt" style="width:105px;padding:3px 6px;font-size:11.5px">
                  <option value="FTA" selected>FTA</option>
                  <option value="OF">OF</option>
                  <option value="EM">EM</option>
                  <option value="NCA">NCA</option>
                  <option value="PARC-FORN">PARC-FORN</option>
                </select>
                <button type="button" class="btn-ghost btn-row-adv-search" data-mat-idx="${mIdx}" style="padding:3px 9px;font-size:11px">Cerca doc. acquisto</button>
              </div>
              <div class="row-adv-results" data-mat-idx="${mIdx}"></div>
            </div>
          </details>
        </td>
      </tr>
    `;
  };
  const renderCostCategorySection = (title, catKey, defaultManualTipo) => {
    const items = materialiCosti
      .map((mc, idx) => ({ mc, idx }))
      .filter(({ mc }) => (mc.cost_category || 'materiale_previsto') === catKey);
    const subTot = items.reduce((s, { mc }) => s + (Number(mc.costo_aggiornato ?? mc.costo_totale_imponibile ?? 0)), 0);
    return `
      <div style="margin-bottom:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px">
          <span style="font-size:12.5px;font-weight:600">${title} (${items.length}) · <span class="muted-small">${fmtEur(subTot)}</span></span>
          <button type="button" class="btn-ghost btn-add-cat-cost" data-tipo="${escapeHtml(defaultManualTipo)}" style="padding:2px 8px;font-size:11px">+ Aggiungi costo</button>
        </div>
        ${items.length > 0 ? `
          <div class="table-wrap">
            <table class="data-table scheda-table">
              <thead>
                <tr><th>Articolo / Fornitore</th><th>Q.tà OC</th><th>Q.tà DDT</th><th>Unit. netto</th><th>Prev. orig.</th><th>Aggiornato</th><th>Scostamento</th><th>Stato / Origine</th></tr>
              </thead>
              <tbody>${items.map(({ mc, idx }) => buildMatRowHtml(mc, idx)).join('')}</tbody>
            </table>
          </div>
        ` : '<div class="muted-small" style="padding:4px 8px;border:1px dashed var(--border);border-radius:6px">Nessuna voce rilevata</div>'}
      </div>
    `;
  };
  const ddtSez = detail.ddt_materiali_sezione || { riepilogo: {}, riconciliazione: {}, ddts: [] };
  const ddtRiep = ddtSez.riepilogo || {};
  const ddtRic = ddtSez.riconciliazione || {};
  const ddtList = Array.isArray(ddtSez.ddts) ? ddtSez.ddts : [];
  const firstOcNum = (detail.cantiere?.oc_numbers?.[0] || '').replace(/^OC\s*/i, '');
  const ddtSectionHtml = `
    <div id="ddt-uscita-section" style="margin-top:10px;margin-bottom:10px;padding:10px;border:1px solid rgba(56,189,248,0.3);border-radius:8px;background:rgba(15,23,42,0.45)">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <div>
          <strong style="font-size:12.5px">🚚 DDT DI USCITA — MATERIALI CONSEGNATI (${ddtList.length})</strong>
          <span class="muted-small" style="margin-left:8px">${ddtList.length === 0 ? 'Nessun DDT associato (non esclude consegne in corso o non ancora registrate)' : 'Dettaglio del consuntivo già calcolato (senza doppia imputazione)'}</span>
        </div>
        <button type="button" id="btn-toggle-ddt-search" class="btn-primary" style="padding:4px 10px;font-size:11.5px">🔍 Cerca e associa DDT di uscita</button>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:6px;margin-bottom:8px">
        <div class="scheda-kpi"><div class="scheda-kpi-label">DDT associati</div><div class="scheda-kpi-val">${ddtRiep.num_ddt ?? ddtList.length}</div></div>
        <div class="scheda-kpi"><div class="scheda-kpi-label">Prev. orig. mat.</div><div class="scheda-kpi-val">${fmtEur(ddtRiep.costo_preventivo_materiali || 0)}</div></div>
        <div class="scheda-kpi"><div class="scheda-kpi-label">Consuntivo maturato</div><div class="scheda-kpi-val">${fmtEur(ddtRiep.costo_consuntivo_maturato || 0)}</div></div>
        <div class="scheda-kpi"><div class="scheda-kpi-label">Residuo previsto</div><div class="scheda-kpi-val">${fmtEur(ddtRiep.costo_preventivo_residuo || 0)}</div></div>
        <div class="scheda-kpi"><div class="scheda-kpi-label">Materiali extra</div><div class="scheda-kpi-val">${fmtEur(ddtRiep.costo_materiali_extra || 0)}</div></div>
        <div class="scheda-kpi"><div class="scheda-kpi-label">Costo aggiornato</div><div class="scheda-kpi-val">${fmtEur(ddtRiep.costo_aggiornato_materiali || 0)}</div></div>
        <div class="scheda-kpi"><div class="scheda-kpi-label">Scostamento</div><div class="scheda-kpi-val">${fmtEur(ddtRiep.scostamento_materiali || 0)}</div></div>
      </div>

      <div class="muted-small" style="display:flex;gap:10px;flex-wrap:wrap;padding:6px 8px;background:rgba(15,23,42,0.55);border-radius:6px;margin-bottom:8px">
        <span><b>Riconciliazione OC / DDT:</b></span>
        <span>Q.tà OC: <b>${ddtRic.qty_prevista_oc ?? 0}</b></span>
        <span>Q.tà uscita: <b>${ddtRic.qty_uscita ?? 0}</b></span>
        <span>Q.tà residua: <b>${ddtRic.qty_residua ?? 0}</b></span>
        <span>Eccedente: <b>${ddtRic.qty_eccedente ?? 0}</b></span>
        <span>Aggiuntivi: <b>${ddtRic.materiali_aggiuntivi ?? 0}</b></span>
        <span>Sostitutivi: <b>${ddtRic.materiali_sostitutivi ?? 0}</b></span>
        <span>Resi: <b>${ddtRic.resi ?? 0}</b></span>
        <span>Da riconciliare: <b>${ddtRic.materiali_da_riconciliare ?? 0}</b></span>
      </div>

      <div id="ddt-search-panel" class="hidden" style="margin-bottom:8px;padding:8px;border:1px dashed rgba(56,189,248,0.4);border-radius:6px;background:rgba(15,23,42,0.65)">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px">
          <input id="ddt-s-code" type="text" value="${escapeHtml(c.codice || '')}" placeholder="Cod. commessa" style="width:110px;padding:3px 7px;font-size:11.5px" />
          <input id="ddt-s-oc" type="text" value="${escapeHtml(firstOcNum)}" placeholder="Rif. OC" style="width:95px;padding:3px 7px;font-size:11.5px" />
          <input id="ddt-s-num" type="text" placeholder="N° DDT" style="width:95px;padding:3px 7px;font-size:11.5px" />
          <input id="ddt-s-client" type="text" value="${escapeHtml(c.cliente || '')}" placeholder="Cliente" style="width:145px;padding:3px 7px;font-size:11.5px" />
          <input id="ddt-s-from" type="date" title="Dal" style="width:120px;padding:3px 6px;font-size:11.5px" />
          <input id="ddt-s-to" type="date" title="Al" style="width:120px;padding:3px 6px;font-size:11.5px" />
          <input id="ddt-s-art" type="text" placeholder="Codice o descr. articolo..." style="flex:1;min-width:150px;padding:3px 7px;font-size:11.5px" />
          <button type="button" id="btn-run-ddt-search" class="btn-primary" style="padding:3px 10px;font-size:11.5px">Cerca DDT</button>
        </div>
        <div id="ddt-search-results"></div>
      </div>

      ${ddtList.length === 0 ? '<div class="muted-small">Nessun DDT di uscita associato a questa commessa.</div>' : `
        <div class="table-wrap"><table class="data-table scheda-table">
          <thead><tr><th>N° DDT</th><th>Data</th><th>Destinatario</th><th>Riferimento commessa</th><th>Articoli</th><th>Costo netto cons.</th><th>Stato associazione</th><th>Giobby / Azioni</th></tr></thead>
          <tbody>
            ${ddtList.map((d, dIdx) => `
              <tr class="ddt-main-row">
                <td><button type="button" class="btn-ghost btn-toggle-ddt-row" data-ddt-idx="${dIdx}" style="padding:1px 6px;font-size:11px;margin-right:4px">▸</button><b>${escapeHtml(d.doc_number || '-')}</b></td>
                <td>${escapeHtml(fmtDateIt(d.doc_date) || '-')}</td>
                <td>${escapeHtml(d.destinatario || '-')}</td>
                <td class="muted-small">${escapeHtml(d.riferimento_commessa || '-')}</td>
                <td>${d.num_articoli}</td>
                <td><b>${fmtEur(d.costo_netto_consegnato || 0)}</b></td>
                <td><span class="${d.stato_associazione === 'Manuale Hub AI' ? 'badge-ok' : 'pill'}">${escapeHtml(d.stato_associazione)}</span></td>
                <td style="white-space:nowrap">
                  ${d.giobby_url ? `<a href="${escapeHtml(d.giobby_url)}" target="_blank" rel="noopener noreferrer">Giobby ↗</a>` : '-'}
                  ${d.assoc_id ? ` <button type="button" class="btn-ghost btn-int06-revoke" data-assoc-id="${escapeHtml(d.assoc_id)}" style="padding:1px 6px;font-size:10.5px">Revoca</button>` : ''}
                </td>
              </tr>
              <tr class="ddt-detail-tr hidden" data-ddt-idx="${dIdx}">
                <td colspan="8" style="background:rgba(15,23,42,0.65);padding:8px">
                  <div class="table-wrap"><table class="data-table scheda-table">
                    <thead><tr><th>Cod.</th><th>Descrizione</th><th>Magazzino</th><th>Q.tà / UM</th><th>Prezzo unit. netto</th><th>Origine prezzo</th><th>Costo cons.</th><th>Riconciliazione OC</th><th></th></tr></thead>
                    <tbody>
                      ${(d.rows || []).map((r, rIdx) => `
                        <tr>
                          <td><code>${escapeHtml(r.code || '-')}</code></td>
                          <td>${escapeHtml(r.description || '-')}</td>
                          <td>${escapeHtml(r.warehouse || '-')}</td>
                          <td><b>${r.qty} ${escapeHtml(r.uom || '')}</b></td>
                          <td>${r.unit_price_net != null ? fmtEur(r.unit_price_net) : '<span class="badge-err">Mancante</span>'}</td>
                          <td class="muted-small">${escapeHtml(r.price_origin || '-')}</td>
                          <td><b>${fmtEur(r.costo_consuntivo || 0)}</b></td>
                          <td>
                            <span class="${r.is_extra || r.qty_eccedente > 0 ? 'badge-warn' : (r.missing_cost ? 'badge-err' : 'badge-ok')}" style="font-size:10.5px">${escapeHtml(r.oc_match)}</span>
                            ${r.qty_eccedente > 0 ? `<div class="muted-small" style="font-size:10px">Eccedenza: +${r.qty_eccedente} ${escapeHtml(r.uom || '')}</div>` : ''}
                          </td>
                          <td>
                            ${r.missing_cost ? `<button type="button" class="btn-primary btn-ddt-row-price" data-ddt-idx="${dIdx}" data-ridx="${rIdx}" data-alias-key="${escapeHtml(r.alias_key || '')}" data-code="${escapeHtml(r.code || '')}" data-desc="${escapeHtml(r.description || '')}" data-uom="${escapeHtml(r.uom || '')}" style="padding:2px 7px;font-size:10.5px">Valorizza</button>` : ''}
                          </td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table></div>
                  <div class="ddt-inline-price-box" data-ddt-idx="${dIdx}" style="margin-top:6px"></div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table></div>
      `}
    </div>
  `;

  const costSectionsHtml = [
    renderCostCategorySection('🧱 Materiali previsti', 'materiale_previsto', 'Materiale Manuale'),
    ddtSectionHtml,
    renderCostCategorySection('➕ Materiali extra preventivo', 'materiale_extra', 'Materiale Manuale'),
    renderCostCategorySection('🛠️ Lavorazioni previste ed extra', 'lavorazione', 'Posa Manuale'),
    renderCostCategorySection('👷 Manodopera interna', 'manodopera_interna', 'Posa Manuale'),
    renderCostCategorySection('🤝 Manodopera esterna', 'manodopera_esterna', 'Posa Manuale'),
    renderCostCategorySection('🚚 Altri costi di esecuzione', 'altri_costi', 'Trasporto / Altro')
  ].join('');

  const ocVendite = vendite.filter(v => String(v.tipo || '').toUpperCase() === 'OC');
  const ocTopLinks = ocVendite.map(oc =>
    oc.giobby_url
      ? `<a class="pill" href="${escapeHtml(oc.giobby_url)}" target="_blank" rel="noopener noreferrer">OC ${escapeHtml(oc.doc_number || '-')} (${fmtEur(oc.amount)}) ↗</a>`
      : `<span class="pill">OC ${escapeHtml(oc.doc_number || '-')} (${fmtEur(oc.amount)})</span>`
  ).join('');

  $('#marg-detail-body').innerHTML = `
    <div class="scheda-topbar">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        ${codiciLabel ? `<span class="pill">Codice: <b>${escapeHtml(codiciLabel)}</b></span>` : ''}
        <span class="pill">Cliente: <b>${escapeHtml(c.cliente || c.titolo || '-')}</b></span>
        <span class="pill">Stato: <b>${escapeHtml(c.stato_sal || '-')}</b></span>
        ${ocTopLinks}
        ${c.agente ? `<span class="pill">Agente: <b>${escapeHtml(c.agente)}</b></span>` : ''}
        <span class="pill ${completezzaStato.cls}">Completezza dati: <b>${completezzaStato.label}</b></span>
      </div>
      <button id="btn-export-cantiere-csv" class="btn-ghost" type="button">📥 Esporta Excel Cantiere</button>
    </div>

    <!-- 1. RICAVI E INCASSI -->
    <section class="scheda-section">
      <div class="scheda-section-head">
        <h4>📈 RICAVI E INCASSI</h4>
        <div style="display:flex;gap:8px;align-items:center">
          ${sf ? `<span class="pill ${sf.tone === 'ok' ? 'pill-ok' : 'pill-warn'}">${escapeHtml(sf.label)}</span>` : ''}
          <button type="button" class="btn-ghost btn-toggle-ext" data-target="tbl-vendite" style="padding:3px 9px;font-size:11.5px">Mostra dettagli</button>
        </div>
      </div>
      <div class="scheda-kpi-grid">
        <div class="scheda-kpi ${ricavoPrevisto === 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Ricavo previsto Genesy</div>
          <div class="scheda-kpi-val">${fmtEur(ricavoPrevisto)}</div>
          <div class="scheda-kpi-sub">${ricavoPrevisto === 0 ? 'Non impostato / Da verificare' : 'Netto IVA (economico)'}</div>
        </div>
        <div class="scheda-kpi ${!fatturatoImponibileCompleto ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Fatturato imponibile</div>
          <div class="scheda-kpi-val">${fatturatoImponibile != null ? fmtEur(fatturatoImponibile) : 'Non disponibile'}</div>
          <div class="scheda-kpi-sub">${fatturatoImponibileCompleto ? 'Netto IVA Giobby' : 'Alcune FTV senza imponibile'}</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">IVA</div>
          <div class="scheda-kpi-val">${fatturatoIva != null ? fmtEur(fatturatoIva) : 'Non disponibile'}</div>
          <div class="scheda-kpi-sub">Imposta da documenti Giobby</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Fatturato lordo</div>
          <div class="scheda-kpi-val">${fmtEur(fatturatoLordo)}</div>
          <div class="scheda-kpi-sub">Valore finanziario (FTV + Man.)</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Acconti</div>
          <div class="scheda-kpi-val">${accontiDisplay}</div>
          <div class="scheda-kpi-sub">Quote di acconto rilevate</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Saldi</div>
          <div class="scheda-kpi-val">${saldiDisplay}</div>
          <div class="scheda-kpi-sub">Fatturazione a saldo</div>
        </div>
        <div class="scheda-kpi ${incassatoEff > 0 ? 'scheda-kpi-ok' : ''}">
          <div class="scheda-kpi-label">Incassato effettivo</div>
          <div class="scheda-kpi-val">${incassatoEff != null ? fmtEur(incassatoEff) : 'Non disponibile'}</div>
          <div class="scheda-kpi-sub">Flusso finanziario incassato</div>
        </div>
        <div class="scheda-kpi ${residuoIncassare > 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Residuo da incassare</div>
          <div class="scheda-kpi-val">${residuoIncassare != null ? fmtEur(residuoIncassare) : 'Non disponibile'}</div>
          <div class="scheda-kpi-sub">Crediti clienti aperti</div>
        </div>
      </div>
      <div class="table-wrap">
        <table id="tbl-vendite" class="data-table scheda-table">
          <thead>
            <tr>
              <th>Tipo</th><th>Numero</th><th>Data</th><th>Descrizione</th><th>Importo</th><th>Giobby</th>
              <th class="col-ext">Cliente</th><th class="col-ext">Stato</th><th class="col-ext">Fonte</th><th class="col-ext"></th>
            </tr>
          </thead>
          <tbody>${venditeRows || '<tr><td colspan="6" class="muted-small">Nessuna fattura di vendita collegata</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <!-- 2. COSTI E PAGAMENTI -->
    <section class="scheda-section">
      <div class="scheda-section-head">
        <h4>📉 COSTI E PAGAMENTI</h4>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="muted-small">${escapeHtml(detail.fta_source || 'Costi contabili netti IVA')}</span>
          <button type="button" id="btn-open-doc-search-direct" class="btn-primary" style="padding:3px 9px;font-size:11.5px">🔍 Cerca &amp; Associa Fatture / Righe</button>
          <button type="button" class="btn-ghost btn-toggle-ext" data-target="tbl-acquisti" style="padding:3px 9px;font-size:11.5px">Mostra dettagli</button>
        </div>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;padding:8px 10px;background:rgba(255,255,255,0.02);border:1px solid var(--border);border-radius:8px;">
        <span class="muted-small" style="font-weight:600;">🏭 Fornitori individuati:</span>
        ${fornitoriIndividuati.length > 0
          ? fornitoriIndividuati.map(sup => `
              <span class="pill" style="display:inline-flex;align-items:center;gap:5px">
                <b>${escapeHtml(sup.name)}</b>
                <span class="muted-small">(${escapeHtml((sup.sources || []).slice(0, 2).join(', '))})</span>
                <button type="button" class="btn-ghost btn-search-supplier-docs" data-supplier="${escapeHtml(sup.name)}" style="padding:1px 6px;font-size:11px" title="Cerca documenti di questo fornitore">🔍 Cerca doc.</button>
              </span>
            `).join('')
          : '<span class="muted-small">Nessuno rilevato automaticamente</span>'}
        <div style="display:flex;gap:5px;align-items:center;margin-left:auto">
          <input id="inp-add-supplier" type="text" placeholder="Indica fornitore (es. Italwood)..." style="width:170px;padding:4px 7px;font-size:12px" />
          <input id="inp-add-supplier-mat" type="text" placeholder="Materiale (opz.)" style="width:120px;padding:4px 7px;font-size:12px" />
          <button id="btn-add-supplier" type="button" class="btn-ghost" style="padding:4px 8px;font-size:11.5px">+ Fornitore</button>
        </div>
      </div>

      <div class="scheda-kpi-grid">
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Costi materiali documentati</div>
          <div class="scheda-kpi-val">${fmtEur(costiMatDoc)}</div>
          <div class="scheda-kpi-sub">${escapeHtml(c.fonte_costo_materiali || 'FTA imponibili')}</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Costi materiali stimati</div>
          <div class="scheda-kpi-val">${fmtEur(costiMatStim)}</div>
          <div class="scheda-kpi-sub">Da listino / DDT valorizzati</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Materiali da magazzino</div>
          <div class="scheda-kpi-val">${fmtEur(costiMagazzino)}</div>
          <div class="scheda-kpi-sub">${ddts.length} DDT collegati</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Ordini fornitori e impegni</div>
          <div class="scheda-kpi-val">${fmtEur(ordiniFornImpegni)}</div>
          <div class="scheda-kpi-sub">Impegni residui OF (imponibile)</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Costi posa e lavorazioni</div>
          <div class="scheda-kpi-val">${fmtEur(costiPosaTot)}</div>
          <div class="scheda-kpi-sub">Int: ${fmtEur(costiPosaInt)} · Artig.: ${fmtEur(costiPosaArt)}</div>
        </div>
        <div class="scheda-kpi ${Number(c.manual_da_verificare_count || 0) > 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Costi manuali</div>
          <div class="scheda-kpi-val">${fmtEur(costiManuali)}</div>
          <div class="scheda-kpi-sub">${Number(c.manual_da_verificare_count || 0) > 0 ? `${c.manual_da_verificare_count} voci: verificare imponibile` : 'Inserimenti manuali netti IVA'}</div>
        </div>
        <div class="scheda-kpi ${!hasVerifiedCosts && fatturatoLordo > 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Totale costi (netto IVA)</div>
          <div class="scheda-kpi-val">${fmtEur(totaleCosti)}</div>
          <div class="scheda-kpi-sub">${!hasVerifiedCosts ? 'Da verificare / Nessun costo collegato' : 'Totale costi economici'}</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Pagamenti fornitori</div>
          <div class="scheda-kpi-val">Non disponibile</div>
          <div class="scheda-kpi-sub">Stato pagamenti FTA non esposto</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Residuo da pagare</div>
          <div class="scheda-kpi-val">Non disponibile</div>
          <div class="scheda-kpi-sub">Non determinabile dai dati attuali</div>
        </div>
      </div>

      ${costSectionsHtml}

      <div class="table-wrap">
        <table id="tbl-acquisti" class="data-table scheda-table">
          <thead>
            <tr>
              <th>Tipo</th><th>Numero</th><th>Data</th><th>Descrizione</th><th>Importo</th><th>Giobby</th>
              <th class="col-ext">Fornitore / Esecutore</th><th class="col-ext">Fonte</th><th class="col-ext"></th>
            </tr>
          </thead>
          <tbody>${acquistiRows || '<tr><td colspan="6" class="muted-small">Nessun documento di acquisto collegato</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <!-- 3. MARGINALITÀ -->
    <section class="scheda-section">
      <div class="scheda-section-head">
        <h4>📊 MARGINALITÀ</h4>
        <span class="muted-small">Tutti i calcoli economici usano valori netti IVA (imponibile)</span>
      </div>
      <div class="scheda-kpi-grid">
        <div class="scheda-kpi ${ricavoPrevisto === 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Ricavo preventivato</div>
          <div class="scheda-kpi-val">${fmtEur(ricavoPrevisto)}</div>
          <div class="scheda-kpi-sub">Economico netto IVA · Genesy</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Ricavo aggiornato</div>
          <div class="scheda-kpi-val">${fmtEur(c.ricavo_aggiornato ?? Math.max(ricavoPrevisto, fatturatoImponibile || 0))}</div>
          <div class="scheda-kpi-sub">Fatt. netto: ${fatturatoImponibile != null ? fmtEur(fatturatoImponibile) : 'N/D'} · Lordo: ${fmtEur(fatturatoLordo)}</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Costo preventivo originale</div>
          <div class="scheda-kpi-val">${fmtEur(c.costo_preventivo_materiali || 0)}</div>
          <div class="scheda-kpi-sub">Base preventivo invariata</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Costo consuntivo maturato</div>
          <div class="scheda-kpi-val">${fmtEur(c.costo_consuntivo_totale ?? c.costo_consuntivo_maturato ?? 0)}</div>
          <div class="scheda-kpi-sub">DDT, FTA, manodopera e manuali</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Costo residuo previsto</div>
          <div class="scheda-kpi-val">${fmtEur(c.costo_preventivo_residuo || 0)}</div>
          <div class="scheda-kpi-sub">Da consegnare / completare</div>
        </div>
        <div class="scheda-kpi ${!hasVerifiedCosts && fatturatoLordo > 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Costo complessivo aggiornato</div>
          <div class="scheda-kpi-val">${fmtEur(totaleCosti)}</div>
          <div class="scheda-kpi-sub">Maturato + Residuo + Posa</div>
        </div>
        <div class="scheda-kpi ${Number(c.totale_costi_extra_preventivo || 0) > 0 ? 'scheda-kpi-warn' : ''}">
          <div class="scheda-kpi-label">Totale costi extra preventivo</div>
          <div class="scheda-kpi-val">${fmtEur(c.totale_costi_extra_preventivo || 0)}</div>
          <div class="scheda-kpi-sub">Eccedenze, extra DDT e aggiunte</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Scostamento economico</div>
          <div class="scheda-kpi-val">${Number(c.scostamento_materiali || 0) > 0 ? '+' : ''}${fmtEur(c.scostamento_materiali || 0)}</div>
          <div class="scheda-kpi-sub">Aggiornato vs Preventivo orig.</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Marginalità preventivata</div>
          <div class="scheda-kpi-val">${c.margine_preventivato != null ? fmtEur(c.margine_preventivato) : marginePrevistoDisplay}</div>
          <div class="scheda-kpi-sub">Ricavo prev. − Costo prev. orig.</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Marginalità aggiornata</div>
          <div class="scheda-kpi-val">${c.margine_aggiornato != null ? fmtEur(c.margine_aggiornato) : margineProvvisorioDisplay}</div>
          <div class="scheda-kpi-sub">Su costo complessivo aggiornato</div>
        </div>
        <div class="scheda-kpi ${margineEffettivoDeterminabile ? 'scheda-kpi-ok' : 'scheda-kpi-warn'}">
          <div class="scheda-kpi-label">Marginalità consuntiva finale</div>
          <div class="scheda-kpi-val">${margineEffettivoDisplay}</div>
          <div class="scheda-kpi-sub">${margineEffettivoSub}</div>
        </div>
        <div class="scheda-kpi">
          <div class="scheda-kpi-label">Saldo finanziario</div>
          <div class="scheda-kpi-val">${saldoFinanziarioDisplay}</div>
          <div class="scheda-kpi-sub">Da incassare: ${residuoIncassare != null ? fmtEur(residuoIncassare) : 'N/D'}</div>
        </div>
        <div class="scheda-kpi ${completezzaStato.cls === 'pill-ok' ? 'scheda-kpi-ok' : 'scheda-kpi-warn'}">
          <div class="scheda-kpi-label">Completezza dei dati</div>
          <div class="scheda-kpi-val">${completezzaStato.label}</div>
          <div class="scheda-kpi-sub">Assoc.: ${assocStato.certe || 0} certe · ${assocStato.manuali || 0} man. · ${assocStato.da_verificare || 0} da verif.</div>
        </div>
      </div>
    </section>

    <!-- SEZIONI OPERATIVE ESPANDIBILI (INIZIALMENTE CHIUSE) -->
    <details class="scheda-details">
      <summary><span>➕ Inserimento manuale vendite</span><span class="muted-small">Apri per aggiungere</span></summary>
      <div class="scheda-details-body">
        <form id="form-manual-vendita" class="manual-add-row">
          <select name="tipo">
            <option value="FTV Manuale">FTV Manuale</option>
            <option value="Acconto Manuale">Acconto</option>
            <option value="Rettifica Vendita">Rettifica</option>
          </select>
          <input name="doc_number" type="text" placeholder="N° Doc" style="width:85px" />
          <input name="doc_date" type="date" value="${new Date().toISOString().slice(0, 10)}" />
          <input name="description" type="text" placeholder="Descrizione vendita mancante..." style="flex:1;min-width:150px" required />
          <input name="amount" type="number" step="0.01" placeholder="Imponibile €" style="width:105px" required />
          <label class="muted-small" style="display:inline-flex;gap:4px;align-items:center;"><input name="is_taxable" type="checkbox" checked /> Netto IVA</label>
          <button class="btn-primary" type="submit" style="padding:5px 10px">+ Aggiungi Vendita</button>
        </form>
      </div>
    </details>

    <details id="det-manual-cost" class="scheda-details">
      <summary><span>➕ Inserimento manuale costi</span><span class="muted-small">${(ftaExtras.length + ddtWarehouse.length) > 0 ? `${ftaExtras.length + ddtWarehouse.length} suggerimenti` : 'Apri per aggiungere'}</span></summary>
      <div class="scheda-details-body">
        ${ftaExtrasHtml}
        <form id="form-manual-acquisto" class="manual-add-row">
          <select name="tipo">
            <option value="FTA Manuale">FTA / Fattura Acquisto</option>
            <option value="Materiale Manuale">Materiale</option>
            <option value="Posa Manuale">Posa / Artigiano</option>
            <option value="Trasporto / Altro">Trasporto / Altro</option>
          </select>
          <input name="doc_number" type="text" placeholder="N° Doc" style="width:85px" />
          <input name="doc_date" type="date" value="${new Date().toISOString().slice(0, 10)}" />
          <input name="partner" type="text" placeholder="Fornitore" style="width:130px" />
          <input name="description" type="text" placeholder="Descrizione costo mancante..." style="flex:1;min-width:140px" required />
          <input name="amount" type="number" step="0.01" placeholder="Imponibile €" style="width:105px" required />
          <label class="muted-small" style="display:inline-flex;gap:4px;align-items:center;"><input name="is_taxable" type="checkbox" checked /> Netto IVA</label>
          <button class="btn-primary" type="submit" style="padding:5px 10px">+ Aggiungi Costo</button>
        </form>
      </div>
    </details>

    <details id="det-doc-search" class="scheda-details">
      <summary><span>⚙️ Dettagli avanzati</span><span class="muted-small">Quote fatture cumulative &amp; ricerca documentale</span></summary>
      <div class="scheda-details-body">
        <div style="margin:0 0 10px;padding:10px;border:1px solid rgba(59,130,246,0.28);background:rgba(59,130,246,0.06);border-radius:8px;">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <span style="font-size:12px;font-weight:600;">🔍 Cerca &amp; Riconcilia FTA Giobby:</span>
            <input id="fta-search-input" type="search" placeholder="N° fattura, fornitore (es. Italwood) o cliente..." style="flex:1;min-width:200px;" />
            <button id="btn-search-fta-giobby" type="button" class="btn-primary" style="padding:5px 10px;font-size:12px;">Cerca FTA</button>
          </div>
          <div id="fta-search-results" style="margin-top:8px;"></div>
        </div>
        <div id="int06-assoc-box" style="padding:10px;border:1px solid rgba(16,185,129,0.3);background:rgba(16,185,129,0.05);border-radius:8px;">
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:6px;">
            <input id="int06-supplier" type="search" placeholder="Fornitore (es. Italwood)..." style="width:165px;" />
            <input id="int06-doc-search" type="search" placeholder="Articolo, descr., n° doc..." style="flex:1;min-width:170px;" />
            <select id="int06-doc-type" style="width:115px;">
              <option value="">Tutti i tipi</option>
              <option value="FTA">FTA</option>
              <option value="NCA">NCA</option>
              <option value="OF">OF</option>
              <option value="EM">EM</option>
              <option value="DDT">DDT</option>
              <option value="PARC-FORN">PARC-FORN</option>
              <option value="FTV">FTV</option>
              <option value="NCV">NCV</option>
            </select>
            <input id="int06-date-from" type="date" title="Dal" style="width:125px;" />
            <input id="int06-date-to" type="date" title="Al" style="width:125px;" />
            <input id="int06-min-amt" type="number" step="0.01" placeholder="Min €" style="width:80px;" />
            <input id="int06-max-amt" type="number" step="0.01" placeholder="Max €" style="width:80px;" />
            <label class="muted-small" style="display:inline-flex;gap:4px;align-items:center;"><input id="int06-pre2026" type="checkbox" /> Pre-2026</label>
            <label class="muted-small" style="display:inline-flex;gap:4px;align-items:center;"><input id="int06-unlinked" type="checkbox" /> Solo non associati</label>
            <button id="btn-int06-search" type="button" class="btn-primary" style="padding:5px 10px;font-size:12px;">Cerca Doc Giobby</button>
          </div>
          <div id="int06-search-results" style="margin-top:8px;"></div>
        </div>
      </div>
    </details>

    <details class="scheda-details">
      <summary><span>⚠ Proposte da confermare</span><span class="muted-small">${dubbieList.length} proposte · ${hubAssocs.length} assoc. manuali</span></summary>
      <div class="scheda-details-body">
        ${dubbieList.length > 0 ? `
          <div style="margin-bottom:10px;">
            <div style="font-size:12px;font-weight:600;margin-bottom:4px;">Proposte da verificare (${dubbieList.length} · senza attribuzione economica definitiva)</div>
            <div class="table-wrap"><table class="data-table">
              <thead><tr><th>Tipo</th><th>N°</th><th>Data</th><th>Controparte</th><th>Riferimento</th><th>Totale</th><th>Motivo</th><th>Azioni</th></tr></thead>
              <tbody>
                ${dubbieList.map(op => `
                  <tr>
                    <td><code>${escapeHtml(op.doc_type)}</code></td>
                    <td>${escapeHtml(op.doc_number || '-')}</td>
                    <td>${escapeHtml(op.doc_date || '-')}</td>
                    <td>${escapeHtml(op.contact_name || '-')}</td>
                    <td class="muted-small">${escapeHtml(op.reference || '-')}</td>
                    <td>${fmtEur(op.total_amount)}</td>
                    <td class="muted-small">${escapeHtml(op.motivo_dubbio || op.match_reason || '')}</td>
                    <td style="white-space:nowrap">
                      <button type="button" class="btn-primary btn-int06-confirm-prop" data-doc-id="${escapeHtml(op.id)}" data-doc-type="${escapeHtml(op.doc_type)}" data-doc-num="${escapeHtml(op.doc_number || '')}" data-doc-date="${escapeHtml(op.doc_date || '')}" data-partner="${escapeHtml(op.contact_name || '')}" data-ref="${escapeHtml(op.reference || '')}" data-amt="${Number(op.total_amount || 0)}" style="padding:2px 7px;font-size:11px">Conferma</button>
                      <button type="button" class="btn-ghost btn-int06-reject-prop" data-doc-id="${escapeHtml(op.id)}" data-doc-type="${escapeHtml(op.doc_type)}" data-doc-num="${escapeHtml(op.doc_number || '')}" data-amt="${Number(op.total_amount || 0)}" style="padding:2px 7px;font-size:11px">Rifiuta</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>
          </div>
        ` : '<p class="muted-small">Nessuna proposta dubbia in attesa di conferma.</p>'}
        ${hubAssocs.length > 0 ? `
          <div>
            <div style="font-size:12px;font-weight:600;margin-bottom:4px;">Associazioni Manuali Nexus (${hubAssocs.length})</div>
            <div class="table-wrap"><table class="data-table">
              <thead><tr><th>Stato</th><th>Doc</th><th>Controparte</th><th>Quota</th><th>Motivazione</th><th>Autore / Data</th><th></th></tr></thead>
              <tbody>
                ${hubAssocs.map(ha => `
                  <tr>
                    <td><span class="${ha.status === 'active' ? 'badge-ok' : 'badge-warn'}">${escapeHtml(ha.status)}</span></td>
                    <td><code>${escapeHtml(ha.doc_type)} ${escapeHtml(ha.doc_number || ha.doc_id)}</code></td>
                    <td>${escapeHtml(ha.partner || '-')}</td>
                    <td>${fmtEur(ha.attributed_amount)} / ${fmtEur(ha.total_amount)}</td>
                    <td class="muted-small">${escapeHtml(ha.status === 'revoked' ? (ha.revoke_reason || ha.reason) : ha.reason)}</td>
                    <td class="muted-small">${escapeHtml(ha.author || '-')} · ${escapeHtml((ha.updated_at || '').slice(0, 10))}</td>
                    <td>${ha.status === 'active' ? `<button type="button" class="btn-ghost btn-int06-revoke" data-assoc-id="${escapeHtml(ha.id)}" style="padding:2px 7px;font-size:11px">Revoca</button>` : ''}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table></div>
          </div>
        ` : ''}
      </div>
    </details>

    <details class="scheda-details">
      <summary><span>🔗 Accorpamento ordini</span><span class="muted-small">${mergedChildren.length} accorpati · ${candidates.length} disponibili</span></summary>
      <div class="scheda-details-body">
        ${mergeHtml || '<p class="muted-small">Nessun ordine accorpabile per questo cliente.</p>'}
      </div>
    </details>

    <details class="scheda-details">
      <summary><span>🚚 Altre funzioni operative</span><span class="muted-small">${logisticaDocs.length} OC/OF · ${ddts.length} DDT · Analisi AI</span></summary>
      <div class="scheda-details-body">
        ${excludedHtml}
        ${logisticaDocs.length > 0 ? `
          <div class="table-wrap" style="margin-bottom:10px">
            <table class="data-table">
              <thead><tr><th>Tipo</th><th>N° Doc</th><th>Data</th><th>Controparte</th><th>Riferimento</th><th>Stato</th><th>Ambito</th><th></th></tr></thead>
              <tbody>${logisticaRows}</tbody>
            </table>
          </div>
        ` : ''}
        ${ddtHtml}
        <div style="margin-top:10px;text-align:right">
          <button id="btn-ask-ai-detail" class="btn-primary" type="button">🤖 Chiedi analisi completa all'AI</button>
        </div>
      </div>
    </details>
  `;

  $('#marg-detail-body').querySelectorAll('.btn-toggle-ext').forEach(btn => {
    btn.addEventListener('click', () => {
      const tbl = document.getElementById(btn.dataset.target);
      if (!tbl) return;
      const shown = tbl.classList.toggle('show-ext');
      btn.textContent = shown ? 'Nascondi dettagli' : 'Mostra dettagli';
    });
  });

  $('#btn-search-fta-giobby')?.addEventListener('click', () => runMarginalitaFtaSearch(c));
  $('#fta-search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runMarginalitaFtaSearch(c);
    }
  });

  // INT-06 handlers: conferma/rifiuta proposte, revoca, ricerca e associazione manuale
  $('#marg-detail-body').querySelectorAll('.btn-int06-confirm-prop').forEach(btn => {
    btn.addEventListener('click', async () => {
      const defAmt = Number(btn.dataset.amt || 0);
      const qStr = prompt('Importo da attribuire (€):', String(defAmt));
      if (qStr === null) return;
      const reason = prompt('Motivazione conferma:', 'Proposta verificata e confermata manualmente');
      if (!reason) return;
      try {
        const updated = await api('/api/hub/cantiere-economico/associate-doc', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            doc_id: btn.dataset.docId,
            doc_type: btn.dataset.docType,
            doc_number: btn.dataset.docNum,
            doc_date: btn.dataset.docDate,
            partner: btn.dataset.partner,
            reference: btn.dataset.ref,
            original_amount: defAmt,
            attributed_amount: Number(qStr),
            source: 'proposal_confirmed',
            status: 'active',
            reason
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-int06-reject-prop').forEach(btn => {
    btn.addEventListener('click', async () => {
      const reason = prompt('Motivazione rifiuto proposta:', 'Non pertinente a questa commessa');
      if (!reason) return;
      try {
        const updated = await api('/api/hub/cantiere-economico/associate-doc', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            doc_id: btn.dataset.docId,
            doc_type: btn.dataset.docType,
            doc_number: btn.dataset.docNum,
            original_amount: Number(btn.dataset.amt || 0),
            status: 'rejected',
            reason
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-int06-revoke').forEach(btn => {
    btn.addEventListener('click', async () => {
      const reason = prompt('Motivazione revoca associazione:', 'Associazione errata revocata');
      if (!reason) return;
      try {
        const updated = await api('/api/hub/cantiere-economico/revoke-doc', {
          method: 'POST',
          body: JSON.stringify({ cantiere_id: c.id, assoc_id: btn.dataset.assocId, reason })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });

  const renderCumulDocsTable = (box, docs) => {
    if (!box) return;
    if (!docs || docs.length === 0) {
      box.innerHTML = '<div class="muted-small">Nessun documento di acquisto trovato con i filtri selezionati.</div>';
      return;
    }
    box.innerHTML = `
      <div class="table-wrap"><table class="data-table scheda-table">
        <thead><tr><th>Tipo</th><th>N°</th><th>Data</th><th>Fornitore</th><th>Riferimento</th><th>Imponibile orig.</th><th>Già attr.</th><th>Attr. qui</th><th>Residuo</th><th>Quota imp. € / Righe</th></tr></thead>
        <tbody>
          ${docs.map((d, dIdx) => {
            const impOrig = d.imponibile_originale != null ? d.imponibile_originale : d.total_amount;
            const commAttrTxt = (d.commesse_attribuite || []).map(ca => `${escapeHtml(ca.codice)}${ca.amount != null ? ` (${fmtEur(ca.amount)})` : ''}`).join(', ');
            const hasRows = Array.isArray(d.rows) && d.rows.length > 0;
            return `
              <tr>
                <td><code>${escapeHtml(d.doc_type)}</code></td>
                <td>${escapeHtml(d.doc_number || '-')}</td>
                <td>${escapeHtml(d.doc_date || '-')}</td>
                <td>${escapeHtml(d.contact_name || '-')}</td>
                <td class="muted-small">${escapeHtml(d.reference || '-')}</td>
                <td>${d.taxable_amount != null ? fmtEur(d.taxable_amount) : `${fmtEur(d.total_amount)} <span class="muted-small">(da verif.)</span>`}</td>
                <td class="muted-small">${fmtEur(d.gia_attribuito || 0)}${commAttrTxt ? `<br><span style="font-size:10px">${commAttrTxt}</span>` : ''}</td>
                <td>${fmtEur(d.attribuito_corrente || 0)}</td>
                <td><b>${fmtEur(d.residuo_disponibile ?? d.remaining_amount ?? 0)}</b></td>
                <td style="white-space:nowrap">
                  <input class="int06-quota-inp" type="number" step="0.01" value="${Number(d.residuo_disponibile ?? d.remaining_amount ?? impOrig ?? 0)}" style="width:80px" />
                  <button type="button" class="btn-primary btn-int06-link-doc" data-doc-idx="${dIdx}" data-doc-id="${escapeHtml(d.doc_id)}" data-giobby-id="${escapeHtml(d.giobby_id)}" data-doc-type="${escapeHtml(d.doc_type)}" data-doc-num="${escapeHtml(d.doc_number)}" data-doc-date="${escapeHtml(d.doc_date)}" data-partner="${escapeHtml(d.contact_name)}" data-ref="${escapeHtml(d.reference)}" data-sede="${escapeHtml(d.sede_code)}" data-taxable="${d.taxable_amount ?? ''}" data-total="${Number(impOrig || 0)}" style="padding:2px 8px;font-size:11px">Associa</button>
                  ${hasRows ? `<button type="button" class="btn-ghost btn-open-cumul-rows" data-doc-idx="${dIdx}" style="padding:2px 6px;font-size:11px" title="Associa singole righe o quantità parziali">Righe (${d.rows.length})</button>` : ''}
                </td>
              </tr>
              ${hasRows ? `
                <tr class="cumul-rows-tr hidden" data-doc-idx="${dIdx}">
                  <td colspan="10" style="background:rgba(15,23,42,0.55);padding:8px">
                    <div style="font-size:11.5px;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px">
                      <span><b>Righe documento ${escapeHtml(d.doc_type)} ${escapeHtml(d.doc_number)}</b> · Imponibile orig.: <b>${fmtEur(impOrig)}</b> · Residuo disp.: <b>${fmtEur(d.residuo_disponibile ?? 0)}</b></span>
                      <button type="button" class="btn-primary btn-confirm-cumul-rows" data-doc-idx="${dIdx}" style="padding:3px 9px;font-size:11px">Conferma righe selezionate</button>
                    </div>
                    <table class="data-table scheda-table">
                      <thead><tr><th></th><th>Cod.</th><th>Articolo / Descrizione</th><th>Q.tà doc</th><th>Già attr.</th><th>Q.tà da attr.</th><th>Unit. netto</th><th>Quota imp. €</th></tr></thead>
                      <tbody>
                        ${d.rows.map(r => {
                          const remQty = r.qty != null ? Math.max(0, Math.round((r.qty - (r.allocated_qty || 0)) * 100) / 100) : null;
                          const remAmt = r.net_total != null ? Math.max(0, Math.round((r.net_total - (r.allocated_amount || 0)) * 100) / 100) : 0;
                          const locked = (remQty !== null && remQty <= 0) || (r.net_total > 0 && remAmt <= 0);
                          return `
                            <tr>
                              <td><input type="checkbox" class="cumul-row-chk" data-row-idx="${r.row_idx}" ${locked ? 'disabled' : ''} /></td>
                              <td><code>${escapeHtml(r.code || '-')}</code></td>
                              <td>${escapeHtml(r.description || '-')}</td>
                              <td>${r.qty != null ? `${r.qty} ${escapeHtml(r.uom || '')}` : '-'}</td>
                              <td class="muted-small">${r.allocated_qty > 0 || r.allocated_amount > 0 ? `${r.allocated_qty || ''} (€ ${Number(r.allocated_amount || 0).toFixed(2)}) · ${escapeHtml((r.allocated_commesse || []).join(', '))}` : '-'}</td>
                              <td><input type="number" step="0.01" min="0" max="${remQty ?? ''}" value="${remQty ?? ''}" class="cumul-row-qty" data-unit="${r.unit_price_net ?? ''}" style="width:65px" ${locked ? 'disabled' : ''} /></td>
                              <td>${r.unit_price_net != null ? fmtEur(r.unit_price_net) : '-'}</td>
                              <td><input type="number" step="0.01" min="0" value="${remAmt}" class="cumul-row-amt" style="width:78px" ${locked ? 'disabled' : ''} /></td>
                            </tr>
                          `;
                        }).join('')}
                      </tbody>
                    </table>
                  </td>
                </tr>
              ` : ''}
            `;
          }).join('')}
        </tbody>
      </table></div>
    `;
    box.querySelectorAll('.btn-open-cumul-rows').forEach(btn => {
      btn.addEventListener('click', () => {
        const tr = box.querySelector(`.cumul-rows-tr[data-doc-idx="${btn.dataset.docIdx}"]`);
        if (tr) tr.classList.toggle('hidden');
      });
    });
    box.querySelectorAll('.cumul-row-qty').forEach(inp => {
      inp.addEventListener('input', () => {
        const unit = Number(inp.dataset.unit);
        const amtInp = inp.closest('tr')?.querySelector('.cumul-row-amt');
        if (amtInp && Number.isFinite(unit) && unit > 0) {
          amtInp.value = String(Math.round((Number(inp.value) || 0) * unit * 100) / 100);
        }
      });
    });
    box.querySelectorAll('.btn-confirm-cumul-rows').forEach(btn => {
      btn.addEventListener('click', async () => {
        const d = docs[Number(btn.dataset.docIdx)];
        const panel = box.querySelector(`.cumul-rows-tr[data-doc-idx="${btn.dataset.docIdx}"]`);
        if (!d || !panel) return;
        const rowAllocations = [];
        panel.querySelectorAll('.cumul-row-chk:checked').forEach(chk => {
          const tr = chk.closest('tr');
          const row_idx = Number(chk.dataset.rowIdx);
          const qtyVal = tr.querySelector('.cumul-row-qty')?.value;
          const amtVal = Number(tr.querySelector('.cumul-row-amt')?.value || 0);
          if (amtVal > 0) {
            rowAllocations.push({
              row_idx,
              qty: qtyVal !== '' && qtyVal != null ? Number(qtyVal) : null,
              amount: amtVal
            });
          }
        });
        if (rowAllocations.length === 0) return alert('Seleziona almeno una riga con importo imponibile > 0.');
        const totalAttr = Math.round(rowAllocations.reduce((s, r) => s + r.amount, 0) * 100) / 100;
        const reason = prompt(`Motivazione associazione (${rowAllocations.length} righe, € ${totalAttr.toFixed(2)}):`, 'Associazione righe fattura verificata');
        if (!reason) return;
        try {
          const updated = await api('/api/hub/cantiere-economico/associate-doc', {
            method: 'POST',
            body: JSON.stringify({
              cantiere_id: c.id,
              doc_id: d.doc_id,
              giobby_id: d.giobby_id,
              doc_type: d.doc_type,
              doc_number: d.doc_number,
              doc_date: d.doc_date,
              partner: d.contact_name,
              reference: d.reference,
              sede_code: d.sede_code,
              taxable_amount: d.taxable_amount,
              original_amount: d.imponibile_originale ?? d.total_amount,
              attributed_amount: totalAttr,
              row_allocations: rowAllocations,
              doc_rows: d.rows,
              status: 'active',
              reason
            })
          });
          renderCantiereEconomicModal(updated);
          loadMarginalita();
        } catch (err) { alert(err.message); }
      });
    });
    box.querySelectorAll('.btn-int06-link-doc').forEach(btn => {
      btn.addEventListener('click', async () => {
        const row = btn.closest('tr');
        const quota = Number(row?.querySelector('.int06-quota-inp')?.value || 0);
        const reason = prompt('Motivazione associazione:', 'Associazione manuale quota imponibile verificata');
        if (!reason) return;
        try {
          const updated = await api('/api/hub/cantiere-economico/associate-doc', {
            method: 'POST',
            body: JSON.stringify({
              cantiere_id: c.id,
              doc_id: btn.dataset.docId,
              giobby_id: btn.dataset.giobbyId,
              doc_type: btn.dataset.docType,
              doc_number: btn.dataset.docNum,
              doc_date: btn.dataset.docDate,
              partner: btn.dataset.partner,
              reference: btn.dataset.ref,
              sede_code: btn.dataset.sede,
              taxable_amount: btn.dataset.taxable !== '' ? Number(btn.dataset.taxable) : null,
              original_amount: Number(btn.dataset.total || 0),
              attributed_amount: quota,
              status: 'active',
              reason
            })
          });
          renderCantiereEconomicModal(updated);
          loadMarginalita();
        } catch (err) { alert(err.message); }
      });
    });
  };

  const runInt06DocSearch = async () => {
    const q = $('#int06-doc-search')?.value?.trim() || '';
    const sup = $('#int06-supplier')?.value?.trim() || '';
    const dt = $('#int06-doc-type')?.value || '';
    const dFrom = $('#int06-date-from')?.value || '';
    const dTo = $('#int06-date-to')?.value || '';
    const minA = $('#int06-min-amt')?.value || '';
    const maxA = $('#int06-max-amt')?.value || '';
    const pre = $('#int06-pre2026')?.checked ? '1' : '0';
    const unl = $('#int06-unlinked')?.checked ? '1' : '0';
    const box = $('#int06-search-results');
    if (!box) return;
    box.innerHTML = '<div class="muted-small">Ricerca documenti Giobby...</div>';
    try {
      const qs = new URLSearchParams({
        q, supplier: sup, doc_type: dt, date_from: dFrom, date_to: dTo,
        min_amount: minA, max_amount: maxA, cantiere_id: c.id, pre2026: pre, unlinked: unl
      });
      const res = await api(`/api/hub/cantiere-economico/search-docs?${qs.toString()}`);
      renderCumulDocsTable(box, res.documents || []);
    } catch (err) {
      box.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`;
    }
  };
  $('#btn-int06-search')?.addEventListener('click', runInt06DocSearch);
  $('#int06-doc-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runInt06DocSearch(); }
  });
  $('#int06-supplier')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runInt06DocSearch(); }
  });
  $('#marg-detail-body').querySelectorAll('.btn-add-cat-cost').forEach(btn => {
    btn.addEventListener('click', () => {
      const det = document.getElementById('det-manual-cost');
      if (det) det.open = true;
      const sel = $('#form-manual-acquisto select[name="tipo"]');
      if (sel && btn.dataset.tipo) sel.value = btn.dataset.tipo;
      det?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });
  $('#marg-detail-body').querySelectorAll('.btn-toggle-mat-row').forEach(btn => {
    btn.addEventListener('click', () => {
      const tr = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${btn.dataset.matIdx}"]`);
      if (!tr) return;
      const isHidden = tr.classList.toggle('hidden');
      btn.textContent = isHidden ? '▸' : '▾';
    });
  });
  $('#marg-detail-body').querySelectorAll('.btn-save-mat-row').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mIdx = Number(btn.dataset.matIdx);
      const mc = materialiCosti[mIdx];
      const detailRow = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${mIdx}"]`);
      if (!mc || !detailRow) return;
      const sup = detailRow.querySelector('.mat-edit-sup')?.value?.trim() || '';
      const priceVal = Number(detailRow.querySelector('.mat-edit-price')?.value);
      const reason = detailRow.querySelector('.mat-edit-reason')?.value?.trim() || 'Prezzo unitario confermato manualmente';
      if (!Number.isFinite(priceVal) || priceVal < 0) return alert('Inserisci un prezzo unitario netto valido.');
      try {
        const updated = await api('/api/hub/cantiere-economico/article-alias', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            key: mc.alias_key,
            raw_code: mc.internal_code || '',
            raw_description: mc.internal_desc || mc.materiale || '',
            supplier_name: sup,
            uom: mc.uom || '',
            origin_type: 'Prezzo / corrispondenza manuale',
            unit_price: priceVal,
            reason
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });
  $('#marg-detail-body').querySelectorAll('.btn-revoke-mat-alias').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('Revocare la corrispondenza confermata per questo articolo?')) return;
      try {
        const updated = await api(`/api/hub/cantiere-economico/article-alias?cantiere_id=${encodeURIComponent(c.id)}&key=${encodeURIComponent(btn.dataset.aliasKey)}`, {
          method: 'DELETE'
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });
  // Gestione sezione autonoma DDT DI USCITA - MATERIALI CONSEGNATI
  $('#marg-detail-body').querySelectorAll('.btn-toggle-ddt-row').forEach(btn => {
    btn.addEventListener('click', () => {
      const tr = $('#marg-detail-body').querySelector(`.ddt-detail-tr[data-ddt-idx="${btn.dataset.ddtIdx}"]`);
      if (!tr) return;
      const hidden = tr.classList.toggle('hidden');
      btn.textContent = hidden ? '▸' : '▾';
    });
  });

  $('#btn-toggle-ddt-search')?.addEventListener('click', () => {
    $('#ddt-search-panel')?.classList.toggle('hidden');
  });

  $('#btn-run-ddt-search')?.addEventListener('click', async () => {
    const box = $('#ddt-search-results');
    if (!box) return;
    box.innerHTML = '<div class="muted-small">Ricerca DDT di uscita...</div>';
    try {
      const qs = new URLSearchParams({
        cantiere_id: c.id,
        commessa_code: $('#ddt-s-code')?.value?.trim() || '',
        oc_ref: $('#ddt-s-oc')?.value?.trim() || '',
        ddt_number: $('#ddt-s-num')?.value?.trim() || '',
        client: $('#ddt-s-client')?.value?.trim() || '',
        date_from: $('#ddt-s-from')?.value || '',
        date_to: $('#ddt-s-to')?.value || '',
        article: $('#ddt-s-art')?.value?.trim() || ''
      });
      const res = await api(`/api/hub/cantiere-economico/search-ddt?${qs.toString()}`);
      const ddts = res.ddts || [];
      if (ddts.length === 0) {
        box.innerHTML = '<div class="muted-small">Nessun DDT di uscita trovato con questi criteri.</div>';
        return;
      }
      box.innerHTML = `
        <div class="table-wrap"><table class="data-table scheda-table">
          <thead><tr><th>N° DDT</th><th>Data</th><th>Destinatario</th><th>Riferimento</th><th>Articoli</th><th>Commesse collegate</th><th></th></tr></thead>
          <tbody>
            ${ddts.map((d, idx) => {
              const linkedTxt = (d.commesse_attribuite || []).map(x => escapeHtml(x.codice)).join(', ') || '-';
              return `
                <tr>
                  <td><b>${escapeHtml(d.doc_number || '-')}</b></td>
                  <td>${escapeHtml(fmtDateIt(d.doc_date) || '-')}</td>
                  <td>${escapeHtml(d.contact_name || '-')}</td>
                  <td class="muted-small">${escapeHtml(d.reference || '-')}</td>
                  <td>${Array.isArray(d.rows) ? d.rows.length : 0}</td>
                  <td class="muted-small">${linkedTxt}</td>
                  <td><button type="button" class="btn-primary btn-assoc-ddt-item" data-idx="${idx}" style="padding:2px 8px;font-size:11px">Associa DDT</button></td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table></div>
      `;
      box.querySelectorAll('.btn-assoc-ddt-item').forEach(abtn => {
        abtn.addEventListener('click', async () => {
          const d = ddts[Number(abtn.dataset.idx)];
          if (!d) return;
          const reason = prompt(`Motivazione associazione DDT ${d.doc_number}:`, `DDT di uscita ${d.doc_number} verificato per commessa ${c.codice}`);
          if (!reason) return;
          try {
            const updated = await api('/api/hub/cantiere-economico/associate-doc', {
              method: 'POST',
              body: JSON.stringify({
                cantiere_id: c.id,
                doc_id: d.doc_id,
                giobby_id: d.giobby_id,
                doc_type: 'DDT',
                doc_number: d.doc_number,
                doc_date: d.doc_date,
                partner: d.contact_name,
                reference: d.reference,
                sede_code: d.sede_code,
                taxable_amount: 0,
                original_amount: 0,
                attributed_amount: 0,
                doc_rows: d.rows,
                status: 'active',
                reason
              })
            });
            renderCantiereEconomicModal(updated);
            loadMarginalita();
          } catch (err) { alert(err.message); }
        });
      });
    } catch (err) {
      box.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`;
    }
  });

  // Valorizzazione rapida su riga DDT (riusa ricerca magazzino, ricerca acquisti e costo manuale)
  $('#marg-detail-body').querySelectorAll('.btn-ddt-row-price').forEach(btn => {
    btn.addEventListener('click', () => {
      const dIdx = btn.dataset.ddtIdx;
      const box = $('#marg-detail-body').querySelector(`.ddt-inline-price-box[data-ddt-idx="${dIdx}"]`);
      if (!box) return;
      const code = btn.dataset.code || '';
      const desc = btn.dataset.desc || '';
      const uom = btn.dataset.uom || 'NR';
      const aliasKey = btn.dataset.aliasKey || '';
      box.innerHTML = `
        <div style="padding:8px;border:1px solid rgba(56,189,248,0.35);border-radius:6px;background:rgba(15,23,42,0.75)">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
            <span class="muted-small">Valorizza riga DDT: <b>${escapeHtml(code ? `${code} - ${desc}` : desc)}</b></span>
            <button type="button" class="btn-ghost btn-close-ddt-inline" style="padding:1px 6px;font-size:11px">✕</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <input type="text" class="ddt-val-q" value="${escapeHtml(desc.slice(0, 60))}" style="flex:1;min-width:160px;padding:3px 7px;font-size:11px" />
            <button type="button" class="btn-primary btn-ddt-val-wh" style="padding:3px 8px;font-size:11px">📦 Cerca magazzino</button>
            <button type="button" class="btn-primary btn-ddt-val-purch" style="padding:3px 8px;font-size:11px">🧾 Cerca acquisti</button>
            <input type="number" step="0.01" min="0" class="ddt-val-manual-p" placeholder="Prezzo netto €" style="width:95px;padding:3px 7px;font-size:11px" />
            <input type="text" class="ddt-val-manual-sup" placeholder="Fornitore" style="width:120px;padding:3px 7px;font-size:11px" />
            <button type="button" class="btn-primary btn-ddt-val-save" style="padding:3px 8px;font-size:11px">Salva manuale</button>
          </div>
          <div class="ddt-val-res" style="margin-top:6px"></div>
        </div>
      `;
      box.querySelector('.btn-close-ddt-inline')?.addEventListener('click', () => { box.innerHTML = ''; });
      const savePriceAlias = async (unitPrice, supplierName, originType, originDoc, reason) => {
        const updated = await api('/api/hub/cantiere-economico/article-alias', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            key: aliasKey,
            raw_code: code,
            raw_description: desc,
            supplier_name: supplierName || '',
            uom,
            origin_type: originType,
            origin_doc: originDoc || '',
            unit_price: unitPrice,
            reason
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      };
      box.querySelector('.btn-ddt-val-save')?.addEventListener('click', async () => {
        const p = Number(box.querySelector('.ddt-val-manual-p')?.value);
        if (!Number.isFinite(p) || p < 0) return alert('Inserisci un prezzo netto valido.');
        const sup = box.querySelector('.ddt-val-manual-sup')?.value?.trim() || '';
        try { await savePriceAlias(p, sup, 'Prezzo manuale su riga DDT', '', 'Prezzo inserito su riga DDT'); } catch (err) { alert(err.message); }
      });
      box.querySelector('.btn-ddt-val-wh')?.addEventListener('click', async () => {
        const q = box.querySelector('.ddt-val-q')?.value?.trim() || '';
        const resEl = box.querySelector('.ddt-val-res');
        resEl.innerHTML = '<div class="muted-small">Ricerca magazzino...</div>';
        try {
          const r = await api(`/api/hub/cantiere-economico/search-warehouse?q=${encodeURIComponent(q)}&warehouse=all&limit=12`);
          const items = (r.items || []).filter(x => x.unit_price_net != null);
          if (items.length === 0) { resEl.innerHTML = '<div class="muted-small">Nessun articolo con costo trovato in magazzino.</div>'; return; }
          resEl.innerHTML = `<table class="data-table scheda-table"><thead><tr><th>Cod.</th><th>Descrizione</th><th>Mag.</th><th>Prezzo netto</th><th>Origine</th><th></th></tr></thead><tbody>${items.map((it, i) => `<tr><td><code>${escapeHtml(it.code)}</code></td><td>${escapeHtml(it.description)}</td><td>${escapeHtml(it.warehouse)}</td><td><b>${fmtEur(it.unit_price_net)}</b></td><td class="muted-small">${escapeHtml(it.price_origin)}</td><td><button type="button" class="btn-primary btn-ddt-pick-wh" data-i="${i}" style="padding:2px 7px;font-size:10.5px">Applica</button></td></tr>`).join('')}</tbody></table>`;
          resEl.querySelectorAll('.btn-ddt-pick-wh').forEach(pb => pb.addEventListener('click', async () => {
            const it = items[Number(pb.dataset.i)];
            if (it) await savePriceAlias(it.unit_price_net, it.supplier_name, it.price_origin || 'Magazzino', it.code, `Associato magazzino ${it.code}`);
          }));
        } catch (err) { resEl.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`; }
      });
      box.querySelector('.btn-ddt-val-purch')?.addEventListener('click', async () => {
        const q = box.querySelector('.ddt-val-q')?.value?.trim() || '';
        const resEl = box.querySelector('.ddt-val-res');
        resEl.innerHTML = '<div class="muted-small">Ricerca acquisti...</div>';
        try {
          const r = await api(`/api/hub/cantiere-economico/search-article-prices?q=${encodeURIComponent(q)}&uom=${encodeURIComponent(uom)}`);
          const cands = r.candidates || [];
          if (cands.length === 0) { resEl.innerHTML = '<div class="muted-small">Nessuna riga di acquisto trovata.</div>'; return; }
          resEl.innerHTML = `<table class="data-table scheda-table"><thead><tr><th>Articolo</th><th>Fornitore</th><th>Prezzo netto</th><th>Doc.</th><th></th></tr></thead><tbody>${cands.slice(0, 10).map((cd, i) => `<tr><td>${escapeHtml(cd.origin_desc)}</td><td>${escapeHtml(cd.supplier || '-')}</td><td><b>${fmtEur(cd.price)}</b></td><td class="muted-small">${escapeHtml(cd.doc_type || cd.source)} ${escapeHtml(cd.doc_number || '')}</td><td><button type="button" class="btn-primary btn-ddt-pick-p" data-i="${i}" style="padding:2px 7px;font-size:10.5px">Utilizza prezzo</button></td></tr>`).join('')}</tbody></table>`;
          resEl.querySelectorAll('.btn-ddt-pick-p').forEach(pb => pb.addEventListener('click', async () => {
            const cd = cands[Number(pb.dataset.i)];
            if (cd) await savePriceAlias(cd.price, cd.supplier, cd.origin_type || 'Acquisti', `${cd.doc_type || ''} ${cd.doc_number || ''}`.trim(), `Prezzo storico acquisto (${cd.doc_number || cd.source})`);
          }));
        } catch (err) { resEl.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`; }
      });
    });
  });

  // Tre percorsi operativi nella riga espansa (Cerca in magazzino | Cerca acquisti | Inserisci costo manuale)
  $('#marg-detail-body').querySelectorAll('.btn-row-mode').forEach(btn => {
    btn.addEventListener('click', () => {
      const mIdx = btn.dataset.matIdx;
      const mode = btn.dataset.mode;
      const detailRow = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${mIdx}"]`);
      if (!detailRow) return;
      detailRow.querySelectorAll('.row-mode-panel').forEach(panel => {
        if (panel.dataset.mode === mode) panel.classList.toggle('hidden');
        else panel.classList.add('hidden');
      });
    });
  });

  $('#marg-detail-body').querySelectorAll('.mat-detail-tr').forEach(detailRow => {
    const qtyBasis = Number(detailRow.dataset.qtyBasis || 1) || 1;
    const priceInp = detailRow.querySelector('.mat-edit-price');
    const totalInp = detailRow.querySelector('.mat-edit-total');
    const resEl = detailRow.querySelector('.mat-manual-result');
    const uomLabel = detailRow.querySelector('.btn-search-mat-cand')?.dataset?.uom || 'NR';
    if (priceInp && totalInp && resEl) {
      priceInp.addEventListener('input', () => {
        const p = Number(priceInp.value);
        if (Number.isFinite(p) && p >= 0 && priceInp.value !== '') {
          const tot = Math.round(p * qtyBasis * 100) / 100;
          totalInp.value = String(tot);
          resEl.textContent = `Risultante: ${fmtEur(tot)} (${qtyBasis} ${uomLabel})`;
        } else {
          totalInp.value = '';
          resEl.textContent = `Risultante: ${fmtEur(0)} (${qtyBasis} ${uomLabel})`;
        }
      });
      totalInp.addEventListener('input', () => {
        const t = Number(totalInp.value);
        if (Number.isFinite(t) && t >= 0 && totalInp.value !== '') {
          const u = Math.round((t / qtyBasis) * 1000) / 1000;
          priceInp.value = String(u);
          resEl.textContent = `Risultante: ${fmtEur(t)} (${qtyBasis} ${uomLabel} · ${fmtEur(u)}/cad)`;
        } else {
          priceInp.value = '';
          resEl.textContent = `Risultante: ${fmtEur(0)} (${qtyBasis} ${uomLabel})`;
        }
      });
    }
  });

  $('#marg-detail-body').querySelectorAll('.btn-row-adv-search').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mIdx = btn.dataset.matIdx;
      const detailRow = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${mIdx}"]`);
      const advBox = detailRow?.querySelector('.row-adv-results');
      if (!detailRow || !advBox) return;
      const sup = detailRow.querySelector('.row-adv-sup')?.value?.trim() || '';
      const q = detailRow.querySelector('.row-adv-q')?.value?.trim() || '';
      const dt = detailRow.querySelector('.row-adv-dt')?.value || 'FTA';
      advBox.innerHTML = '<div class="muted-small">Ricerca documenti di acquisto...</div>';
      try {
        const qs = new URLSearchParams({ q, supplier: sup, doc_type: dt, cantiere_id: c.id });
        const res = await api(`/api/hub/cantiere-economico/search-docs?${qs.toString()}`);
        renderCumulDocsTable(advBox, res.documents || []);
      } catch (err) {
        advBox.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`;
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-search-mat-cand').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mIdx = Number(btn.dataset.matIdx);
      const mc = materialiCosti[mIdx];
      const detailRow = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${mIdx}"]`);
      const resBox = detailRow?.querySelector('.mat-cand-results');
      if (!mc || !detailRow || !resBox) return;
      const q = detailRow.querySelector('.mat-cand-q')?.value?.trim() || '';
      const sup = detailRow.querySelector('.mat-cand-sup')?.value?.trim() || '';
      const uom = btn.dataset.uom || '';
      resBox.innerHTML = '<div class="muted-small">Ricerca righe articolo nei documenti di acquisto...</div>';
      try {
        const res = await api(`/api/hub/cantiere-economico/search-article-prices?q=${encodeURIComponent(q)}&supplier=${encodeURIComponent(sup)}&uom=${encodeURIComponent(uom)}`);
        const cands = res.candidates || [];
        if (cands.length === 0) {
          resBox.innerHTML = '<div class="muted-small">Nessuna riga di acquisto trovata. Prova a semplificare la ricerca o rimuovere il filtro fornitore.</div>';
          return;
        }
        resBox.innerHTML = `
          <table class="data-table scheda-table">
            <thead><tr><th>Articolo</th><th>Fornitore</th><th>Prezzo unit. netto</th><th>UM</th><th>Documento e Data</th><th>Azioni</th></tr></thead>
            <tbody>
              ${cands.slice(0, 12).map((cd, cIdx) => `
                <tr>
                  <td>${cd.origin_code ? `<code>${escapeHtml(cd.origin_code)}</code> ` : ''}${escapeHtml(cd.origin_desc || '-')}</td>
                  <td>${escapeHtml(cd.supplier || '-')}</td>
                  <td><b>${fmtEur(cd.price)}</b></td>
                  <td>${escapeHtml(cd.uom || '-')}</td>
                  <td class="muted-small">${cd.giobby_url ? `<a href="${escapeHtml(cd.giobby_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(cd.doc_type || cd.origin_type || cd.source)} ${escapeHtml(cd.doc_number || '')} ↗</a>` : `${escapeHtml(cd.doc_type || cd.origin_type || cd.source)} ${escapeHtml(cd.doc_number || '')}`} ${cd.doc_date ? `(${escapeHtml(fmtDateIt(cd.doc_date))})` : ''}</td>
                  <td style="white-space:nowrap">
                    <button type="button" class="btn-primary btn-use-purch-price" data-cidx="${cIdx}" style="padding:2px 7px;font-size:10.5px">Utilizza prezzo</button>
                    ${cd.doc_number ? `<button type="button" class="btn-ghost btn-assoc-purch-doc" data-cidx="${cIdx}" style="padding:2px 7px;font-size:10.5px">Associa acquisto</button>` : ''}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `;
        resBox.querySelectorAll('.btn-use-purch-price').forEach(cbtn => {
          cbtn.addEventListener('click', async () => {
            const cd = cands[Number(cbtn.dataset.cidx)];
            if (!cd) return;
            try {
              const updated = await api('/api/hub/cantiere-economico/article-alias', {
                method: 'POST',
                body: JSON.stringify({
                  cantiere_id: c.id,
                  key: mc.alias_key,
                  raw_code: mc.internal_code || '',
                  raw_description: mc.internal_desc || mc.materiale || '',
                  target_code: cd.origin_code || '',
                  target_description: cd.origin_desc || '',
                  supplier_name: cd.supplier || '',
                  supplier_code: cd.origin_code || '',
                  supplier_desc: cd.origin_desc || '',
                  uom: cd.uom || mc.uom || '',
                  origin_type: cd.origin_type || 'Prezzo storico acquisto',
                  origin_doc: `${cd.doc_type || ''} ${cd.doc_number || cd.source || ''}`.trim(),
                  unit_price: cd.price,
                  reason: `Prezzo storico acquisto utilizzato (${cd.doc_type || cd.source} ${cd.doc_number || ''})`.trim()
                })
              });
              renderCantiereEconomicModal(updated);
              loadMarginalita();
            } catch (err) { alert(err.message); }
          });
        });
        resBox.querySelectorAll('.btn-assoc-purch-doc').forEach(abtn => {
          abtn.addEventListener('click', async () => {
            const cd = cands[Number(abtn.dataset.cidx)];
            if (!cd) return;
            const advDet = detailRow.querySelector('.row-adv-details');
            if (advDet) advDet.open = true;
            const advSup = detailRow.querySelector('.row-adv-sup');
            const advQ = detailRow.querySelector('.row-adv-q');
            const advDt = detailRow.querySelector('.row-adv-dt');
            if (advSup) advSup.value = cd.supplier || '';
            if (advQ) advQ.value = cd.doc_number || cd.origin_desc || '';
            if (advDt && cd.doc_type) advDt.value = cd.doc_type;
            detailRow.querySelector('.btn-row-adv-search')?.click();
          });
        });
      } catch (err) {
        resBox.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`;
      }
    });
  });

  // Inline warehouse search & multi-article association per OC row
  const bindWhLinkedBoxEvents = (detailRow) => {
    const box = detailRow.querySelector('.wh-linked-items-box');
    const sec = detailRow.querySelector('.wh-linked-section');
    if (!box || !sec) return;
    const recalcTotal = () => {
      const rows = Array.from(box.querySelectorAll('.wh-linked-row'));
      let sum = 0;
      rows.forEach(tr => {
        const qty = Number(tr.querySelector('.wh-link-qty')?.value || 0);
        const price = Number(tr.dataset.price || 0);
        const sub = (Number.isFinite(qty) ? qty : 0) * (Number.isFinite(price) ? price : 0);
        sum += sub;
        const subEl = tr.querySelector('.wh-link-sub');
        if (subEl) subEl.innerHTML = `<b>${fmtEur(sub)}</b>`;
      });
      const cntEl = sec.querySelector('.wh-linked-count');
      const totEl = sec.querySelector('.wh-linked-total');
      const saveBtn = sec.querySelector('.btn-wh-save-links');
      if (cntEl) cntEl.textContent = String(rows.length);
      if (totEl) totEl.textContent = fmtEur(sum);
      if (saveBtn) saveBtn.style.display = rows.length > 0 ? '' : 'none';
    };
    box.querySelectorAll('.wh-link-qty').forEach(inp => inp.addEventListener('input', recalcTotal));
    box.querySelectorAll('.btn-wh-remove-item').forEach(rbtn => {
      rbtn.addEventListener('click', () => {
        rbtn.closest('.wh-linked-row')?.remove();
        recalcTotal();
      });
    });
    recalcTotal();
  };

  $('#marg-detail-body').querySelectorAll('.mat-detail-tr').forEach(detailRow => {
    bindWhLinkedBoxEvents(detailRow);
    const searchInput = detailRow.querySelector('.wh-search-q');
    const searchBtn = detailRow.querySelector('.btn-wh-search');
    if (searchInput && searchBtn) {
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); searchBtn.click(); }
      });
    }
  });

  $('#marg-detail-body').querySelectorAll('.btn-wh-search').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mIdx = Number(btn.dataset.matIdx);
      const mc = materialiCosti[mIdx];
      const detailRow = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${mIdx}"]`);
      const resBox = detailRow?.querySelector('.wh-search-results');
      if (!mc || !detailRow || !resBox) return;
      const q = detailRow.querySelector('.wh-search-q')?.value?.trim() || '';
      const wh = detailRow.querySelector('.wh-search-warehouse')?.value || 'all';
      resBox.innerHTML = '<div class="muted-small">Ricerca anagrafica magazzino in corso...</div>';
      try {
        const res = await api(`/api/hub/cantiere-economico/search-warehouse?q=${encodeURIComponent(q)}&warehouse=${encodeURIComponent(wh)}&limit=30`);
        const items = res.items || [];
        if (items.length === 0) {
          resBox.innerHTML = '<div class="muted-small">Nessun articolo trovato nei magazzini selezionati. Prova con parole chiave più brevi o seleziona "Tutti i magazzini".</div>';
          return;
        }
        resBox.innerHTML = `
          <table class="data-table scheda-table">
            <thead><tr><th>Codice</th><th>Descrizione</th><th>Mag.</th><th>Giacenza</th><th>UM</th><th>Prezzo netto</th><th>Origine / Data / Fornitore</th><th>Q.tà</th><th></th></tr></thead>
            <tbody>
              ${items.map((it, iIdx) => `
                <tr>
                  <td><code>${escapeHtml(it.code || '-')}</code></td>
                  <td>${escapeHtml(it.description || '-')}</td>
                  <td>${escapeHtml(it.warehouse || '-')}</td>
                  <td>${it.stock_qty != null ? escapeHtml(String(it.stock_qty)) : '-'}</td>
                  <td>${escapeHtml(it.uom || 'NR')}</td>
                  <td>${it.unit_price_net != null ? `<b>${fmtEur(it.unit_price_net)}</b>` : '<span class="badge-err">Privo di costo</span>'}</td>
                  <td class="muted-small">${escapeHtml(it.price_origin || '-')}${it.price_date ? ` · ${escapeHtml(it.price_date)}` : ''}${it.supplier_name ? ` · ${escapeHtml(it.supplier_name)}` : ''}</td>
                  <td><input type="number" step="0.01" min="0" class="wh-pick-qty" data-iidx="${iIdx}" value="1" style="width:62px;padding:2px 5px;font-size:11px" /></td>
                  <td><button type="button" class="btn-primary btn-wh-add-item" data-iidx="${iIdx}" style="padding:2px 7px;font-size:10.5px">Associa</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `;
        resBox.querySelectorAll('.btn-wh-add-item').forEach(abtn => {
          abtn.addEventListener('click', () => {
            const iIdx = Number(abtn.dataset.iidx);
            const it = items[iIdx];
            if (!it) return;
            const pickQty = Number(resBox.querySelector(`.wh-pick-qty[data-iidx="${iIdx}"]`)?.value || 1);
            const qty = Number.isFinite(pickQty) && pickQty > 0 ? pickQty : 1;
            const box = detailRow.querySelector('.wh-linked-items-box');
            if (!box) return;
            let tbody = box.querySelector('.wh-linked-tbody');
            if (!tbody) {
              box.innerHTML = `
                <table class="data-table scheda-table" style="margin-bottom:4px">
                  <thead><tr><th>Codice</th><th>Descrizione</th><th>Mag.</th><th>Q.tà</th><th>UM</th><th>Prezzo netto</th><th>Subtotale</th><th>Origine / Fornitore</th><th></th></tr></thead>
                  <tbody class="wh-linked-tbody"></tbody>
                </table>
              `;
              tbody = box.querySelector('.wh-linked-tbody');
            }
            const tr = document.createElement('tr');
            tr.className = 'wh-linked-row';
            tr.dataset.code = it.code || '';
            tr.dataset.desc = it.description || '';
            tr.dataset.wh = it.warehouse || '';
            tr.dataset.price = it.unit_price_net != null ? String(it.unit_price_net) : '';
            tr.dataset.origin = it.price_origin || '';
            tr.dataset.date = it.price_date || '';
            tr.dataset.sup = it.supplier_name || '';
            tr.innerHTML = `
              <td><code>${escapeHtml(it.code || '-')}</code></td>
              <td>${escapeHtml(it.description || '-')}</td>
              <td>${escapeHtml(it.warehouse || '-')}</td>
              <td><input type="number" step="0.01" min="0" class="wh-link-qty" value="${qty}" style="width:70px;padding:2px 5px;font-size:11px" /></td>
              <td><input type="text" class="wh-link-uom" value="${escapeHtml(it.uom || mc.uom || 'NR')}" style="width:52px;padding:2px 5px;font-size:11px" /></td>
              <td>${it.unit_price_net != null ? fmtEur(it.unit_price_net) : '<span class="badge-err">Privo di costo</span>'}</td>
              <td class="wh-link-sub"><b>${fmtEur(qty * Number(it.unit_price_net || 0))}</b></td>
              <td class="muted-small">${escapeHtml(it.price_origin || '-')} ${it.price_date ? `(${escapeHtml(it.price_date)})` : ''}${it.supplier_name ? ` · ${escapeHtml(it.supplier_name)}` : ''}</td>
              <td><button type="button" class="btn-ghost btn-wh-remove-item" style="padding:1px 6px;font-size:11px" title="Rimuovi articolo">✕</button></td>
            `;
            tbody.appendChild(tr);
            bindWhLinkedBoxEvents(detailRow);
          });
        });
      } catch (err) {
        resBox.innerHTML = `<div class="badge-err">${escapeHtml(err.message)}</div>`;
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-wh-save-links').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mIdx = Number(btn.dataset.matIdx);
      const mc = materialiCosti[mIdx];
      const detailRow = $('#marg-detail-body').querySelector(`.mat-detail-tr[data-mat-idx="${mIdx}"]`);
      if (!mc || !detailRow) return;
      const rows = Array.from(detailRow.querySelectorAll('.wh-linked-row'));
      if (rows.length === 0) return alert('Nessun articolo di magazzino da salvare.');
      const items = rows.map(tr => ({
        code: tr.dataset.code || '',
        description: tr.dataset.desc || '',
        warehouse: tr.dataset.wh || '',
        qty: Number(tr.querySelector('.wh-link-qty')?.value || 0),
        uom: tr.querySelector('.wh-link-uom')?.value?.trim() || 'NR',
        unit_price_net: tr.dataset.price !== '' ? Number(tr.dataset.price) : null,
        price_origin: tr.dataset.origin || '',
        price_date: tr.dataset.date || '',
        supplier_name: tr.dataset.sup || ''
      }));
      try {
        const updated = await api('/api/hub/cantiere-economico/warehouse-link', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            row_key: mc.alias_key,
            original_desc: mc.oc_desc || mc.internal_desc || mc.materiale || '',
            items,
            reason: `Associazione diretta ${items.length} articoli di magazzino`
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-wh-revoke-links').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('Revocare l\'associazione degli articoli di magazzino per questa riga?')) return;
      try {
        const updated = await api(`/api/hub/cantiere-economico/warehouse-link?cantiere_id=${encodeURIComponent(c.id)}&row_key=${encodeURIComponent(btn.dataset.aliasKey)}`, {
          method: 'DELETE'
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) { alert(err.message); }
    });
  });

  $('#btn-open-doc-search-direct')?.addEventListener('click', () => {
    const det = document.getElementById('det-doc-search');
    if (det) det.open = true;
    const unlChk = $('#int06-unlinked');
    if (unlChk) unlChk.checked = false;
    runInt06DocSearch();
    det?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  $('#marg-detail-body').querySelectorAll('.btn-search-supplier-docs').forEach(btn => {
    btn.addEventListener('click', () => {
      const det = document.getElementById('det-doc-search');
      if (det) det.open = true;
      const supInp = $('#int06-supplier');
      if (supInp) supInp.value = btn.dataset.supplier || '';
      const unlChk = $('#int06-unlinked');
      if (unlChk) unlChk.checked = false;
      runInt06DocSearch();
      det?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });
  $('#btn-add-supplier')?.addEventListener('click', async () => {
    const name = $('#inp-add-supplier')?.value?.trim();
    if (!name) return alert('Inserisci il nome del fornitore.');
    const material_group = $('#inp-add-supplier-mat')?.value?.trim() || '';
    const existing = (detail.fornitori_individuati || [])
      .filter(s => s.manual)
      .map(s => ({ name: s.name, material_group: (s.material_groups || [])[0] || '' }));
    existing.push({ name, material_group });
    try {
      const updated = await api('/api/hub/cantiere-economico/suppliers', {
        method: 'POST',
        body: JSON.stringify({ cantiere_id: c.id, suppliers: existing })
      });
      renderCantiereEconomicModal(updated);
    } catch (err) { alert(err.message); }
  });

  $('#btn-merge-commessa')?.addEventListener('click', async () => {
    const childId = $('#sel-merge-child')?.value;
    if (!childId) return alert('Seleziona prima un ordine da accorpare.');
    try {
      const updated = await api('/api/hub/cantiere-economico/merge', {
        method: 'POST',
        body: JSON.stringify({ primary_id: c.id, child_id: childId, live_fta: true })
      });
      renderCantiereEconomicModal(updated);
      loadMarginalita();
    } catch (err) {
      alert(err.message);
    }
  });

  $('#marg-detail-body').querySelectorAll('.btn-unmerge-commessa').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const updated = await api(
          `/api/hub/cantiere-economico/merge?primary_id=${encodeURIComponent(c.id)}&child_id=${encodeURIComponent(btn.dataset.child)}`,
          { method: 'DELETE' }
        );
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#btn-export-cantiere-csv')?.addEventListener('click', async () => {
    try {
      await downloadCsvWithAuth(
        `/api/hub/cantiere-economico/export.csv?id=${encodeURIComponent(c.id)}&live_fta=1`,
        `cantiere_${c.codice || c.id}.csv`
      );
    } catch (err) {
      alert(err.message);
    }
  });

  const bindManualForm = (formId, side) => {
    $(formId)?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      try {
        const updated = await api('/api/hub/cantiere-economico/manual-entry', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            side,
            tipo: fd.get('tipo'),
            doc_number: fd.get('doc_number'),
            doc_date: fd.get('doc_date'),
            partner: fd.get('partner') || '',
            description: fd.get('description'),
            amount: Number(fd.get('amount')) || 0,
            is_taxable: fd.get('is_taxable') === 'on',
            live_fta: true
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  };
  bindManualForm('#form-manual-vendita', 'vendita');
  bindManualForm('#form-manual-acquisto', 'acquisto');

  $('#marg-detail-body').querySelectorAll('.btn-add-ddt-wh').forEach(btn => {
    btn.addEventListener('click', async () => {
      const dw = ddtWarehouse[Number(btn.dataset.idx)];
      if (!dw) return;
      try {
        const updated = await api('/api/hub/cantiere-economico/manual-entry', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            side: 'acquisto',
            tipo: dw.tipo,
            doc_number: dw.doc_number,
            doc_date: dw.doc_date,
            partner: dw.partner,
            description: dw.description,
            amount: dw.amount
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-add-ddt-row-cost').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const updated = await api('/api/hub/cantiere-economico/manual-entry', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            side: 'acquisto',
            tipo: 'Materiale Manuale',
            doc_number: btn.dataset.doc ? `DDT ${btn.dataset.doc}` : '',
            doc_date: btn.dataset.date || '',
            partner: 'Magazzino Interno',
            description: btn.dataset.desc || 'Materiale da DDT',
            amount: Number(btn.dataset.amount) || 0
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-add-fta-extra').forEach(btn => {
    btn.addEventListener('click', async () => {
      const ex = ftaExtras[Number(btn.dataset.idx)];
      if (!ex) return;
      try {
        const updated = await api('/api/hub/cantiere-economico/manual-entry', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            side: 'acquisto',
            tipo: ex.tipo,
            doc_number: ex.doc_number,
            doc_date: ex.doc_date,
            partner: ex.partner,
            description: ex.description,
            amount: ex.amount
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-del-man').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const updated = await api(
          `/api/hub/cantiere-economico/manual-entry?cantiere_id=${encodeURIComponent(c.id)}&id=${encodeURIComponent(btn.dataset.id)}`,
          { method: 'DELETE' }
        );
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-exclude-doc').forEach(btn => {
    btn.addEventListener('click', async () => {
      const label = btn.dataset.label || btn.dataset.id;
      if (!confirm(`Escludere "${label}" come refuso da questo cantiere?`)) return;
      try {
        const updated = await api('/api/hub/cantiere-economico/exclude-doc', {
          method: 'POST',
          body: JSON.stringify({ cantiere_id: c.id, doc_id: btn.dataset.id })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#btn-restore-excluded')?.addEventListener('click', async () => {
    try {
      const updated = await api(
        `/api/hub/cantiere-economico/exclude-doc?cantiere_id=${encodeURIComponent(c.id)}&doc_id=*`,
        { method: 'DELETE' }
      );
      renderCantiereEconomicModal(updated);
      loadMarginalita();
    } catch (err) {
      alert(err.message);
    }
  });

  const recalcDdtRow = (tr) => {
    if (!tr) return;
    const qtyInp = tr.querySelector('.ddt-qty-input');
    const priceInp = tr.querySelector('.ddt-price-input');
    const qty = Number(qtyInp?.value) || 0;
    const unit = Number(priceInp?.value) || 0;
    const rowTot = Math.round(qty * unit * 100) / 100;
    const rowTotEl = tr.querySelector('.ddt-row-total');
    if (rowTotEl) {
      rowTotEl.dataset.val = String(rowTot);
      rowTotEl.textContent = fmtEur(rowTot);
    }
    const addCostBtn = tr.querySelector('.btn-add-ddt-row-cost');
    if (addCostBtn) {
      addCostBtn.dataset.amount = String(rowTot);
      if (qtyInp) {
        addCostBtn.dataset.desc = `${qtyInp.dataset.desc || ''} (${qty} ${qtyInp.dataset.uom || ''})`.trim();
      }
    }
    const block = tr.closest('.ddt-block');
    const docTotEl = block?.querySelector('.ddt-doc-total');
    if (docTotEl && block) {
      let sum = 0;
      block.querySelectorAll('.ddt-row-total').forEach(el => { sum += Number(el.dataset.val) || 0; });
      docTotEl.textContent = fmtEur(Math.round(sum * 100) / 100);
    }
  };

  $('#marg-detail-body').querySelectorAll('.ddt-price-input, .ddt-qty-input').forEach(inp => {
    inp.addEventListener('input', () => recalcDdtRow(inp.closest('tr')));
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        inp.closest('tr')?.querySelector('.btn-save-ddt-price')?.click();
      }
    });
  });

  $('#marg-detail-body').querySelectorAll('.btn-save-ddt-price').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tr = btn.closest('tr');
      const inp = tr?.querySelector('.ddt-price-input');
      const qtyInp = tr?.querySelector('.ddt-qty-input');
      try {
        const updated = await api('/api/hub/cantiere-economico/ddt-price', {
          method: 'POST',
          body: JSON.stringify({
            cantiere_id: c.id,
            doc_number: inp.dataset.doc,
            row_key: inp.dataset.key,
            unit_price: inp.value,
            qty: qtyInp?.value ?? null,
            live_fta: true
          })
        });
        renderCantiereEconomicModal(updated);
        loadMarginalita();
      } catch (err) {
        alert(err.message);
      }
    });
  });

  $('#btn-ask-ai-detail')?.addEventListener('click', () => {
    $('#modal-marg-detail').classList.add('hidden');
    switchView('ai');
    sendQuestion(`Incrocia i dati del cantiere "${c.titolo}" (${c.codice || c.id}) con ordini, DDT, fatturazione Giobby e marginalità.`);
  });
}

$('#btn-sync-live')?.addEventListener('click', async () => {
  const btn = $('#btn-sync-live');
  if (!btn || btn.disabled) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ Sync Genesy + Giobby...';
  try {
    const res = await api('/api/hub/sync-live', { method: 'POST', body: '{}' });
    btn.textContent = `✅ Sync OK (${res.commesseCount} comm.)`;
    await loadExplorer();
    if (state.activeView && state.activeView !== 'ai') {
      switchView(state.activeView);
    }
    setTimeout(() => { btn.textContent = orig; }, 3500);
  } catch (err) {
    alert(`Errore sync live: ${err.message}`);
    btn.textContent = orig;
  } finally {
    btn.disabled = false;
  }
});

$('#marg-refresh')?.addEventListener('click', loadMarginalita);
$('#marg-scope')?.addEventListener('change', loadMarginalita);
$('#marg-export-csv')?.addEventListener('click', async () => {
  const q = $('#marg-search')?.value?.trim() || '';
  const scope = $('#marg-scope')?.value || 'all';
  try {
    await downloadCsvWithAuth(
      `/api/hub/marginalita/export.csv?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}`,
      `marginalita_cantieri.csv`
    );
  } catch (err) {
    alert(err.message);
  }
});
$('#marg-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#marg-search')?.value?.trim() || '';
  const scope = $('#marg-scope')?.value || 'all';
  try {
    await downloadCsvWithAuth(
      `/api/hub/marginalita/export.xlsx?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}`,
      `marginalita_cantieri_${new Date().toISOString().slice(0, 10)}.xlsx`
    );
  } catch (err) {
    alert(err.message);
  }
});
let margTimer = null;
$('#marg-search')?.addEventListener('input', () => {
  clearTimeout(margTimer);
  margTimer = setTimeout(loadMarginalita, 300);
});

function populateEsecutoreSelect() {
  const tipo = $('#rap-tipo').value;
  const sel = $('#rap-esecutore');
  sel.innerHTML = '';
  if (!state.listini) return;
  if (tipo === 'interno') {
    const opt = document.createElement('option');
    opt.value = 'interno';
    opt.textContent = `${state.listini.interno?.nome || 'Personale Interno'} (€${state.listini.interno?.tariffa_oraria || 28}/h)`;
    sel.appendChild(opt);
  } else {
    for (const art of (state.listini.artigiani || [])) {
      const opt = document.createElement('option');
      opt.value = art.id;
      opt.textContent = `${art.nome} (€${art.tariffa_oraria}/h)`;
      sel.appendChild(opt);
    }
  }
}

$('#rap-tipo')?.addEventListener('change', populateEsecutoreSelect);

function renderListiniBox() {
  const box = $('#listini-box');
  if (!state.listini) return;
  const isAdmin = state.user?.role === 'ADMIN';
  $('#listini-role-hint').textContent = isAdmin ? 'Admin: puoi modificare le tariffe orarie' : 'Sola lettura';

  const renderMq = (mqObj) => Object.entries(mqObj || {}).map(([k, v]) => `${k}: €${v}`).join(' · ');
  let html = `
    <div class="listino-card">
      <strong>👷 ${escapeHtml(state.listini.interno?.nome || 'Personale Interno')}</strong>
      <div class="muted-small" style="margin-top:4px">
        Tariffa oraria: <b>€${state.listini.interno?.tariffa_oraria || 28}/h</b>
        ${isAdmin ? `<button class="btn-ghost" style="margin-left:8px;padding:2px 8px" onclick="window.__editRate('interno')">Modifica €/h</button>` : ''}
      </div>
      <div class="muted-small" style="margin-top:4px">Mq: ${escapeHtml(renderMq(state.listini.interno?.tariffe_mq))}</div>
    </div>
  `;
  for (const art of (state.listini.artigiani || [])) {
    html += `
      <div class="listino-card">
        <strong>🧰 ${escapeHtml(art.nome)}</strong>
        <div class="muted-small" style="margin-top:4px">
          Tariffa oraria: <b>€${art.tariffa_oraria}/h</b>
          ${isAdmin ? `<button class="btn-ghost" style="margin-left:8px;padding:2px 8px" onclick="window.__editRate('${escapeHtml(art.id)}')">Modifica €/h</button>` : ''}
        </div>
        <div class="muted-small" style="margin-top:4px">Mq: ${escapeHtml(renderMq(art.tariffe_mq))}</div>
      </div>
    `;
  }
  box.innerHTML = html;
}

window.__editRate = async (targetId) => {
  const val = prompt('Inserisci la nuova tariffa oraria (€/h):');
  if (val === null) return;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return alert('Importo non valido');
  if (targetId === 'interno') {
    state.listini.interno.tariffa_oraria = num;
  } else {
    const art = (state.listini.artigiani || []).find(a => a.id === targetId);
    if (art) art.tariffa_oraria = num;
  }
  await api('/api/hub/listini', {
    method: 'POST',
    body: JSON.stringify({ listini_posa: state.listini })
  });
  renderListiniBox();
  populateEsecutoreSelect();
};

async function loadRapportiniAndListini() {
  if (!$('#rap-data').value) {
    $('#rap-data').value = new Date().toISOString().slice(0, 10);
  }
  const [listRes, rapRes, cantRes] = await Promise.all([
    api('/api/hub/listini'),
    api('/api/hub/rapportini'),
    state.cantieriCache.length ? Promise.resolve({ cantieri: state.cantieriCache }) : api('/api/cantieri?limit=50')
  ]);
  state.listini = listRes.listini_posa;
  state.cantieriCache = cantRes.cantieri || [];

  const dl = $('#cantieri-datalist');
  dl.innerHTML = '';
  for (const c of state.cantieriCache) {
    const opt = document.createElement('option');
    opt.value = c.codice_commessa ? `${c.nome} (${c.codice_commessa})` : c.nome;
    dl.appendChild(opt);
  }

  populateEsecutoreSelect();
  renderListiniBox();

  const tbody = $('#rap-tbody');
  const items = rapRes.rapportini || [];
  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9">Nessun rapportino registrato.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const r of items) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(r.data)}</td>
      <td>${escapeHtml(r.cantiere_nome || r.quote_code)}</td>
      <td>${r.tipo_esecutore === 'artigiano' ? '🧰 Artigiano' : '👷 Interno'}</td>
      <td>${escapeHtml(r.esecutore_nome)}</td>
      <td>${escapeHtml(r.tipo_lavorazione)}</td>
      <td>${r.ore_lavorate}h / ${r.mq_posati}mq</td>
      <td><strong>${fmtEur(r.costo_calcolato)}</strong> <span class="muted-small">(${escapeHtml(r.criterio_calcolo || '')})</span></td>
      <td>${escapeHtml(r.note)}</td>
      <td><button class="btn-ghost" type="button" onclick="window.__delRap('${escapeHtml(r.id)}')">Elimina</button></td>
    `;
    tbody.appendChild(tr);
  }
}

window.__delRap = async (id) => {
  await api(`/api/hub/rapportini/${encodeURIComponent(id)}`, { method: 'DELETE' });
  loadRapportiniAndListini();
};

$('#rap-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const rawCant = $('#rap-cantiere').value.trim();
  const match = rawCant.match(/\(([^)]+)\)$/);
  const quoteCode = match ? match[1] : '';
  const cantObj = state.cantieriCache.find(c => rawCant.toLowerCase().includes((c.nome || '').toLowerCase()));
  const sel = $('#rap-esecutore');
  const esecNome = sel.options[sel.selectedIndex]?.textContent?.split(' (€')[0] || '';

  const res = await api('/api/hub/rapportini', {
    method: 'POST',
    body: JSON.stringify({
      cantiere_id: cantObj?.id || '',
      cantiere_nome: rawCant,
      quote_code: cantObj?.codice_commessa || quoteCode,
      data: $('#rap-data').value,
      tipo_esecutore: $('#rap-tipo').value,
      esecutore_id: sel.value,
      esecutore_nome: esecNome,
      tipo_lavorazione: $('#rap-lav').value,
      ore_lavorate: Number($('#rap-ore').value) || 0,
      mq_posati: Number($('#rap-mq').value) || 0,
      note: $('#rap-note').value.trim()
    })
  });
  $('#rap-msg').textContent = `Salvato! Costo calcolato: ${fmtEur(res.rapportino.costo_calcolato)}`;
  $('#rap-note').value = '';
  loadRapportiniAndListini();
});

async function loadScadenze() {
  const data = await api('/api/hub/scadenze');
  const tbody = $('#scad-tbody');
  const items = data.scadenze || [];
  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8">Nessuna scadenza registrata.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const s of items) {
    const cls = s.stato === 'SCADUTO' ? 'badge-err' : s.stato === 'IN_SCADENZA' ? 'badge-warn' : 'badge-ok';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="${cls}"><strong>${escapeHtml(s.stato)}</strong></td>
      <td>${escapeHtml(s.tipo)}</td>
      <td>${escapeHtml(s.soggetto)}</td>
      <td>${escapeHtml(s.cantiere_nome || '-')}</td>
      <td>${escapeHtml(s.data_scadenza)}</td>
      <td>${s.giorni_residui !== null ? `${s.giorni_residui} gg` : '-'}</td>
      <td>${escapeHtml(s.note)}</td>
      <td><button class="btn-ghost" type="button" onclick="window.__delScad('${escapeHtml(s.id)}')">Elimina</button></td>
    `;
    tbody.appendChild(tr);
  }
}

window.__delScad = async (id) => {
  await api(`/api/hub/scadenze/${encodeURIComponent(id)}`, { method: 'DELETE' });
  loadScadenze();
};

$('#scad-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/hub/scadenze', {
    method: 'POST',
    body: JSON.stringify({
      tipo: $('#scad-tipo').value,
      soggetto: $('#scad-soggetto').value.trim(),
      cantiere_nome: $('#scad-cantiere').value.trim(),
      data_scadenza: $('#scad-data').value,
      note: $('#scad-note').value.trim()
    })
  });
  $('#scad-soggetto').value = '';
  $('#scad-cantiere').value = '';
  $('#scad-note').value = '';
  loadScadenze();
});

let gstatsCurrentMode = 'overview';
let gstatsTabSeq = 1;
const gstatsTabs = [];
let gstatsActiveTabId = null;

const GSTATS_MULTI_LABELS = {
  year: 'Anno',
  execution_year: 'Anno esec.',
  agent: 'Venditore',
  zone: 'Zona',
  material: 'Materiale',
  contact: 'Origine',
  job_type: 'Tipo lavoro',
  status: 'Stato'
};

function createGstatsTab(customTitle = '', startEmpty = false) {
  const id = `gstats-tab-${gstatsTabSeq}`;
  const num = gstatsTabSeq++;
  return {
    id,
    baseTitle: customTitle || `Ricerca ${num}`,
    mode: 'overview',
    hasSearched: !startEmpty,
    multi: {
      year: [],
      execution_year: [],
      agent: [],
      zone: [],
      material: [],
      contact: [],
      job_type: [],
      status: []
    },
    scalars: {
      sede: 'romagna',
      q: '',
      from: '',
      to: '',
      min_eur: '',
      max_eur: '',
      groupBy: '',
      groupBy2: '',
      decking: false
    },
    cachedData: null,
    aiHistory: [],
    lastAiAnswer: ''
  };
}

function getActiveGstatsTab() {
  if (gstatsTabs.length === 0) {
    const t = createGstatsTab();
    gstatsTabs.push(t);
    gstatsActiveTabId = t.id;
  }
  let tab = gstatsTabs.find(t => t.id === gstatsActiveTabId);
  if (!tab) {
    tab = gstatsTabs[0];
    gstatsActiveTabId = tab.id;
  }
  return tab;
}

function computeGstatsTabLabel(tab) {
  const parts = [];
  if (tab.scalars.sede === 'all') parts.push('PR+BO');
  else if (tab.scalars.sede === 'bologna') parts.push('BO');
  for (const field of ['agent', 'zone', 'material', 'contact', 'job_type', 'status', 'year']) {
    if (tab.multi[field]?.length) {
      parts.push(tab.multi[field].slice(0, 2).join('+'));
    }
  }
  if (tab.scalars.q) parts.push(`"${tab.scalars.q}"`);
  if (tab.scalars.min_eur || tab.scalars.max_eur) {
    parts.push(`${tab.scalars.min_eur || '0'}–${tab.scalars.max_eur || '∞'}€`);
  }
  if (parts.length === 0) return tab.baseTitle;
  const label = parts.slice(0, 3).join(' · ');
  return label.length > 34 ? `${label.slice(0, 32)}…` : label;
}

function renderGstatsSearchTabs() {
  const bar = $('#gstats-search-tabs');
  if (!bar) return;
  getActiveGstatsTab();
  bar.innerHTML = '';
  for (const tab of gstatsTabs) {
    const isActive = tab.id === gstatsActiveTabId;
    const wrap = document.createElement('div');
    wrap.style.cssText = `display:inline-flex;align-items:center;gap:4px;border-radius:8px;padding:3px 8px;border:1px solid ${isActive ? 'var(--accent, #22c55e)' : 'var(--border, rgba(255,255,255,0.14))'};background:${isActive ? 'rgba(34,197,94,0.14)' : 'rgba(255,255,255,0.03)'};cursor:pointer;font-size:12px`;
    const btn = document.createElement('span');
    btn.textContent = computeGstatsTabLabel(tab);
    btn.style.fontWeight = isActive ? '600' : '400';
    btn.addEventListener('click', () => switchGstatsTab(tab.id));
    wrap.appendChild(btn);

    if (gstatsTabs.length > 1) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.title = 'Chiudi questa ricerca';
      closeBtn.style.cssText = 'background:none;border:none;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;opacity:0.75';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeGstatsTab(tab.id);
      });
      wrap.appendChild(closeBtn);
    }
    bar.appendChild(wrap);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'btn-ghost';
  addBtn.style.cssText = 'font-size:12px;padding:4px 10px';
  addBtn.textContent = '+ Nuova ricerca';
  addBtn.title = 'Apri una nuova scheda di ricerca mantenendo aperte le precedenti';
  addBtn.addEventListener('click', () => {
    saveDomToGstatsTab(getActiveGstatsTab());
    const newTab = createGstatsTab('', true);
    gstatsTabs.push(newTab);
    gstatsActiveTabId = newTab.id;
    syncDomFromGstatsTab(newTab);
    clearGstatsResultsDom('Nuova ricerca pronta: imposta uno o più filtri (oppure usa ✨ Chiedi AI) e clicca Applica.');
  });
  bar.appendChild(addBtn);
}

function clearGstatsResultsDom(message = 'Imposta uno o più filtri e clicca Applica per visualizzare i dati.') {
  if ($('#gstats-summary')) $('#gstats-summary').innerHTML = `<div class="muted-small">${escapeHtml(message)}</div>`;
  if ($('#gstats-active-info')) $('#gstats-active-info').textContent = '';
  if ($('#gstats-primary-card')) $('#gstats-primary-card').classList.add('hidden');
  if ($('#gstats-overview-panels')) $('#gstats-overview-panels').style.display = 'none';
  if ($('#gstats-charts-panel')) $('#gstats-charts-panel').classList.add('hidden');
  if ($('#gstats-quotes-detail-card')) $('#gstats-quotes-detail-card').classList.add('hidden');
  if ($('#gstats-chiusura-panel')) $('#gstats-chiusura-panel').classList.add('hidden');
  if ($('#gstats-concorrenza-panel')) $('#gstats-concorrenza-panel').classList.add('hidden');
}

function switchGstatsTab(tabId) {
  if (tabId === gstatsActiveTabId) return;
  saveDomToGstatsTab(getActiveGstatsTab());
  gstatsActiveTabId = tabId;
  const tab = getActiveGstatsTab();
  syncDomFromGstatsTab(tab);
  if (tab.cachedData) {
    renderGenesyStatsResponse(tab.cachedData);
  } else if (!tab.hasSearched) {
    clearGstatsResultsDom('Nuova ricerca pronta: imposta uno o più filtri (oppure usa ✨ Chiedi AI) e clicca Applica.');
  } else {
    loadGenesyStats();
  }
}

function closeGstatsTab(tabId) {
  if (gstatsTabs.length <= 1) return;
  const idx = gstatsTabs.findIndex(t => t.id === tabId);
  if (idx === -1) return;
  gstatsTabs.splice(idx, 1);
  if (gstatsActiveTabId === tabId) {
    const next = gstatsTabs[Math.max(0, idx - 1)];
    gstatsActiveTabId = next.id;
    syncDomFromGstatsTab(next);
    if (next.cachedData) {
      renderGenesyStatsResponse(next.cachedData);
    } else if (!next.hasSearched) {
      clearGstatsResultsDom('Nuova ricerca pronta: imposta uno o più filtri (oppure usa ✨ Chiedi AI) e clicca Applica.');
    } else {
      loadGenesyStats();
    }
  } else {
    renderGstatsSearchTabs();
  }
}

function saveDomToGstatsTab(tab) {
  if (!tab) return;
  tab.mode = gstatsCurrentMode || 'overview';
  tab.scalars = {
    sede: $('#gstats-sede')?.value || 'romagna',
    q: String($('#gstats-q')?.value || '').trim(),
    from: $('#gstats-from')?.value || '',
    to: $('#gstats-to')?.value || '',
    min_eur: String($('#gstats-min-eur')?.value || '').trim(),
    max_eur: String($('#gstats-max-eur')?.value || '').trim(),
    groupBy: $('#gstats-groupby')?.value || '',
    groupBy2: $('#gstats-groupby2')?.value || '',
    decking: Boolean($('#gstats-decking')?.checked)
  };
}

function syncDomFromGstatsTab(tab) {
  if (!tab) return;
  gstatsCurrentMode = tab.mode || 'overview';
  document.querySelectorAll('.gstats-mode-btn').forEach(b => {
    const active = (b.dataset.mode || 'overview') === gstatsCurrentMode;
    b.classList.toggle('btn-primary', active);
    b.classList.toggle('btn-ghost', !active);
  });
  if ($('#gstats-sede')) $('#gstats-sede').value = tab.scalars.sede || 'romagna';
  if ($('#gstats-q')) $('#gstats-q').value = tab.scalars.q || '';
  if ($('#gstats-from')) $('#gstats-from').value = tab.scalars.from || '';
  if ($('#gstats-to')) $('#gstats-to').value = tab.scalars.to || '';
  if ($('#gstats-min-eur')) $('#gstats-min-eur').value = tab.scalars.min_eur || '';
  if ($('#gstats-max-eur')) $('#gstats-max-eur').value = tab.scalars.max_eur || '';
  if ($('#gstats-groupby')) $('#gstats-groupby').value = tab.scalars.groupBy || '';
  if ($('#gstats-groupby2')) $('#gstats-groupby2').value = tab.scalars.groupBy2 || '';
  if ($('#gstats-decking')) $('#gstats-decking').checked = Boolean(tab.scalars.decking);
  const aiBox = $('#gstats-ai-answer-box');
  const aiBody = $('#gstats-ai-answer-body');
  if (aiBox && aiBody) {
    if (tab.lastAiAnswer) {
      aiBody.innerHTML = renderMarkdown(tab.lastAiAnswer);
      aiBox.classList.remove('hidden');
    } else {
      aiBody.innerHTML = '';
      aiBox.classList.add('hidden');
    }
  }
  for (const field of Object.keys(GSTATS_MULTI_LABELS)) {
    const selId = field === 'execution_year' ? '#gstats-execution-year' : field === 'job_type' ? '#gstats-job-type' : `#gstats-${field}`;
    if ($(selId)) $(selId).value = 'all';
  }
  renderGstatsChips();
  renderGstatsSearchTabs();
}

function renderGstatsChips() {
  const box = $('#gstats-active-chips');
  if (!box) return;
  const tab = getActiveGstatsTab();
  box.innerHTML = '';

  const addChip = (label, onRemove) => {
    const chip = document.createElement('span');
    chip.style.cssText = 'display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:rgba(56,189,248,0.14);border:1px solid rgba(56,189,248,0.35);font-size:11.5px;color:#e0f2fe';
    chip.innerHTML = `<span>${escapeHtml(label)}</span>`;
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.style.cssText = 'background:none;border:none;color:inherit;cursor:pointer;font-size:13px;line-height:1;padding:0 1px';
    x.addEventListener('click', onRemove);
    chip.appendChild(x);
    box.appendChild(chip);
  };

  for (const [field, label] of Object.entries(GSTATS_MULTI_LABELS)) {
    const arr = tab.multi[field] || [];
    for (const val of arr) {
      addChip(`${label}: ${val}`, () => {
        tab.multi[field] = tab.multi[field].filter(v => v !== val);
        loadGenesyStats();
      });
    }
  }
  if (tab.scalars.sede === 'all') {
    addChip('Sede: Tutte (PR + BO)', () => {
      tab.scalars.sede = 'romagna';
      if ($('#gstats-sede')) $('#gstats-sede').value = 'romagna';
      loadGenesyStats();
    });
  }
  if (tab.scalars.from || tab.scalars.to) {
    addChip(`Periodo: ${tab.scalars.from || '...'} → ${tab.scalars.to || '...'}`, () => {
      tab.scalars.from = '';
      tab.scalars.to = '';
      if ($('#gstats-from')) $('#gstats-from').value = '';
      if ($('#gstats-to')) $('#gstats-to').value = '';
      loadGenesyStats();
    });
  }
  if (tab.scalars.min_eur || tab.scalars.max_eur) {
    addChip(`Importo: ${tab.scalars.min_eur || '0'}€ – ${tab.scalars.max_eur || '∞'}€`, () => {
      tab.scalars.min_eur = '';
      tab.scalars.max_eur = '';
      if ($('#gstats-min-eur')) $('#gstats-min-eur').value = '';
      if ($('#gstats-max-eur')) $('#gstats-max-eur').value = '';
      loadGenesyStats();
    });
  }
  if (tab.scalars.decking) {
    addChip('Solo Decking', () => {
      tab.scalars.decking = false;
      if ($('#gstats-decking')) $('#gstats-decking').checked = false;
      loadGenesyStats();
    });
  }
  if (tab.scalars.q) {
    addChip(`Testo: "${tab.scalars.q}"`, () => {
      tab.scalars.q = '';
      if ($('#gstats-q')) $('#gstats-q').value = '';
      loadGenesyStats();
    });
  }
}

function addGstatsMultiFilter(field, val) {
  const clean = String(val ?? '').trim();
  if (!clean || clean === 'all' || clean === 'N/D') return;
  const tab = getActiveGstatsTab();
  if (!tab.multi[field]) tab.multi[field] = [];
  if (!tab.multi[field].includes(clean)) {
    tab.multi[field].push(clean);
  }
  loadGenesyStats();
}

function gstatsPopulateSelect(el, items, defaultLabel, currentVal) {
  if (!el) return;
  const keep = currentVal && currentVal !== 'all' ? currentVal : 'all';
  const opts = [`<option value="all">${escapeHtml(defaultLabel)}</option>`];
  for (const it of (items || [])) {
    const sel = String(it) === String(keep) ? ' selected' : '';
    opts.push(`<option value="${escapeHtml(it)}"${sel}>${escapeHtml(it)}</option>`);
  }
  el.innerHTML = opts.join('');
}

function gstatsBuildQueryParams() {
  const tab = getActiveGstatsTab();
  saveDomToGstatsTab(tab);
  const params = new URLSearchParams();
  params.set('sede', tab.scalars.sede || 'romagna');
  params.set('mode', tab.mode || 'overview');
  if (tab.scalars.q) params.set('q', tab.scalars.q);
  if (tab.scalars.from) params.set('from', tab.scalars.from);
  if (tab.scalars.to) params.set('to', tab.scalars.to);
  if (tab.scalars.min_eur) params.set('min_eur', tab.scalars.min_eur);
  if (tab.scalars.max_eur) params.set('max_eur', tab.scalars.max_eur);
  if (tab.scalars.groupBy) params.set('groupBy', tab.scalars.groupBy);
  if (tab.scalars.groupBy2) params.set('groupBy2', tab.scalars.groupBy2);
  if (tab.scalars.decking) params.set('decking_only', '1');
  for (const field of Object.keys(GSTATS_MULTI_LABELS)) {
    const arr = tab.multi[field] || [];
    if (arr.length > 0) params.set(field, arr.join(','));
  }
  return params;
}

const GSTATS_MODE_TITLES = {
  overview: 'Riepilogo Generale Genesy',
  bdgt_zona: 'Bdgt per Zona (Comuni / Mese)',
  bdgt_prodotto: 'Bdgt per Prodotto / Materiale',
  bdgt_contatto: 'Bdgt per Origine Contatto',
  bdgt_conversioni: 'Bdgt Conversioni & Analisi Ritmo',
  assistente_chiusura: 'Assistente Chiusura (Preventivi Aperti)',
  concorrenza_zone: 'Concorrenza & Pressione Zone'
};

const GSTATS_DIM_LABELS = {
  agent: 'Venditore',
  zone: 'Comune / Zona',
  material: 'Materiale',
  contact: 'Origine Contatto',
  month: 'Mese',
  year: 'Anno',
  sede: 'Sede',
  job_type: 'Tipo Lavoro',
  status: 'Stato',
  agent_month: 'Venditore × Mese',
  zone_month: 'Zona × Mese',
  material_agent: 'Materiale × Venditore',
  contact_agent: 'Contatto × Venditore'
};

async function loadAssistenteChiusura() {
  const params = gstatsBuildQueryParams();
  const sumEl = $('#gstats-summary');
  const listEl = $('#gstats-chiusura-list');
  const primaryCard = $('#gstats-primary-card');
  const ovPanels = $('#gstats-overview-panels');
  const chPanel = $('#gstats-chiusura-panel');
  if (primaryCard) primaryCard.classList.add('hidden');
  if (ovPanels) ovPanels.style.display = 'none';
  if (chPanel) chPanel.classList.remove('hidden');
  if (sumEl) sumEl.innerHTML = '<div class="muted-small">Analisi preventivi aperti e priorità di chiusura...</div>';
  if (listEl) listEl.innerHTML = '';

  try {
    const d = await api(`/api/genesy/stats/assistente-chiusura?${params.toString()}`);
    if (!d.ok) {
      if (sumEl) sumEl.innerHTML = `<div class="error-msg">${escapeHtml(d.error || 'Errore')}</div>`;
      return;
    }
    const s = d.summary || {};
    if (sumEl) {
      sumEl.innerHTML = `
        <div class="sum-card"><div class="sum-label">Preventivi Aperti</div><div class="sum-val">${s.aperti_n || 0}</div></div>
        <div class="sum-card"><div class="sum-label">Valore Aperto Tot.</div><div class="sum-val">${fmtEur(s.aperti_eur)}</div></div>
        <div class="sum-card"><div class="sum-label">Valore Atteso (pesato)</div><div class="sum-val badge-ok">${fmtEur(s.valore_atteso_eur)}</div></div>
        <div class="sum-card"><div class="sum-label">Priorità ALTA</div><div class="sum-val badge-ok">${s.priorita_alta_n || 0}</div></div>
        <div class="sum-card"><div class="sum-label">Fermi &gt; 30 gg</div><div class="sum-val neg">${s.fermi_oltre_30gg_n || 0}</div></div>
      `;
    }
    const infoEl = $('#gstats-active-info');
    if (infoEl) {
      infoEl.textContent = `Assistente Chiusura · Preventivi aperti analizzati: ${s.aperti_n || 0} · Ordinati per priorità (valore atteso × probabilità storica × freschezza) · Ambito: ${d.scope || ''}`;
    }

    const items = d.items || [];
    if (items.length === 0) {
      if (listEl) listEl.innerHTML = '<div class="card muted-small">Nessun preventivo aperto trovato per i filtri selezionati.</div>';
      return;
    }

    if (listEl) {
      listEl.innerHTML = items.map((it, idx) => {
        const badgeCls = it.priority_level === 'ALTA' ? 'pill-ok' : (it.priority_level === 'MEDIA' ? 'pill-warn' : 'pill');
        const adviceHtml = (it.advice || []).map(a => `<li>${escapeHtml(a)}</li>`).join('');
        return `
          <div class="card" style="padding:12px 14px">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">
              <div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <span class="pill ${badgeCls}">${escapeHtml(it.priority_level)} · ${it.priority_score}/100</span>
                  <strong style="font-size:15px">${escapeHtml(it.cliente)}</strong>
                  <code class="muted-small">${escapeHtml(it.quote_code || ('#' + (it.number || '')))}</code>
                  <span class="muted-small">· ${it.days_open} gg fa (${escapeHtml(it.date || '-')})</span>
                </div>
                <div class="muted-small" style="margin-top:4px">
                  Venditore: <strong>${escapeHtml(it.agent)}</strong> · Zona: ${escapeHtml(it.zone)} · Materiale: ${escapeHtml(it.material)} · Origine: ${escapeHtml(it.contact)}
                  ${it.main_description ? `<br/>Voce principale: ${escapeHtml(it.main_description)}` : ''}
                </div>
              </div>
              <div style="text-align:right;min-width:150px">
                <div style="font-size:16px;font-weight:700">${fmtEur(it.value)}</div>
                <div class="muted-small">Prob. storica: <strong>${it.estimated_conv_pct}%</strong> · Atteso: ${fmtEur(it.expected_value)}</div>
                <div class="muted-small">Margine manovra: ${escapeHtml(it.suggested_discount)}</div>
              </div>
            </div>
            <ul style="margin:8px 0 8px 18px;padding:0;font-size:12.5px;line-height:1.45">${adviceHtml}</ul>
            ${(it.appointment_notes || []).length > 0 ? `
              <div style="margin:6px 0 8px;padding:8px 10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border);font-size:12px">
                ${(it.appointment_notes || []).map(n => `
                  <div style="margin-bottom:6px">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                      <strong>${n.source_type === 'audio' ? '🎙️ Audio' : '📝 Nota'} · ${escapeHtml((n.created_at || '').slice(0, 10))} (${escapeHtml(n.created_by || '')})</strong>
                      <button type="button" class="btn-ghost gstats-del-appnote" data-id="${escapeHtml(n.id)}" style="padding:1px 6px;font-size:11px" title="Elimina nota">🗑️</button>
                    </div>
                    ${n.punti_forza?.length ? `<div class="badge-ok">✅ Forza: ${escapeHtml(n.punti_forza.join(' · '))}</div>` : ''}
                    ${n.blocchi?.length ? `<div class="badge-err">⚠️ Blocchi: ${escapeHtml(n.blocchi.join(' · '))}</div>` : ''}
                    ${n.prossimi_passi?.length ? `<div>➡️ Prossimi passi: ${escapeHtml(n.prossimi_passi.join(' · '))}</div>` : ''}
                  </div>
                `).join('')}
              </div>
            ` : ''}
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <button type="button" class="btn-ghost gstats-open-appnote" data-idx="${idx}" style="padding:4px 10px;font-size:12px">🎙️ Appuntamento</button>
              <button type="button" class="btn-ghost gstats-copy-wa" data-idx="${idx}" style="padding:4px 10px;font-size:12px">📋 Copia WhatsApp</button>
              <button type="button" class="btn-primary gstats-ai-quote" data-idx="${idx}" style="padding:4px 10px;font-size:12px">🤖 Strategia AI</button>
              ${it.telefono ? `<span class="muted-small">📞 ${escapeHtml(it.telefono)}</span>` : ''}
            </div>
          </div>
        `;
      }).join('');

      listEl.querySelectorAll('.gstats-open-appnote').forEach(btn => {
        btn.addEventListener('click', () => {
          const it = items[Number(btn.dataset.idx)];
          if (it) openAppnoteModal(it);
        });
      });

      listEl.querySelectorAll('.gstats-del-appnote').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!confirm('Eliminare questa nota appuntamento?')) return;
          const del = await api(`/api/genesy/stats/assistente-chiusura/notes/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
          if (del.ok) loadAssistenteChiusura();
        });
      });

      listEl.querySelectorAll('.gstats-copy-wa').forEach(btn => {
        btn.addEventListener('click', async () => {
          const it = items[Number(btn.dataset.idx)];
          if (!it) return;
          try {
            await navigator.clipboard.writeText(it.whatsapp_draft || '');
            const prev = btn.textContent;
            btn.textContent = '✅ Copiato!';
            setTimeout(() => { btn.textContent = prev; }, 1800);
          } catch {
            prompt('Copia il messaggio WhatsApp:', it.whatsapp_draft || '');
          }
        });
      });

      listEl.querySelectorAll('.gstats-ai-quote').forEach(btn => {
        btn.addEventListener('click', () => {
          const it = items[Number(btn.dataset.idx)];
          if (!it) return;
          const p = `Aiutami a chiudere il preventivo aperto di "${it.cliente}" (${it.quote_code || '#' + it.number}) da € ${it.value}, venditore ${it.agent}, zona ${it.zone}, materiale ${it.material}, canale ${it.contact}, fermo da ${it.days_open} giorni (usa get_assistente_chiusura con q="${it.quote_code || it.cliente}"). Dammi una strategia concreta di trattativa, possibili obiezioni con risposta, eventuali alternative tecniche/sconto sostenibile e un messaggio di follow-up pronto.`;
          switchView('ai');
          const inp = $('#chat-input');
          if (inp) inp.value = p;
          if (typeof sendQuestion === 'function') sendQuestion(p);
        });
      });
    }
  } catch (err) {
    if (sumEl) sumEl.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

async function loadConcorrenzaZone() {
  const params = gstatsBuildQueryParams();
  const sumEl = $('#gstats-summary');
  const tbody = $('#gstats-concorrenza-body');
  const primaryCard = $('#gstats-primary-card');
  const ovPanels = $('#gstats-overview-panels');
  const chPanel = $('#gstats-chiusura-panel');
  const czPanel = $('#gstats-concorrenza-panel');
  if (primaryCard) primaryCard.classList.add('hidden');
  if (ovPanels) ovPanels.style.display = 'none';
  if (chPanel) chPanel.classList.add('hidden');
  if (czPanel) czPanel.classList.remove('hidden');
  if (sumEl) sumEl.innerHTML = '<div class="muted-small">Analisi pressione competitiva per zona...</div>';

  try {
    const d = await api(`/api/genesy/stats/concorrenza-zone?${params.toString()}`);
    if (!d.ok) {
      if (sumEl) sumEl.innerHTML = `<div class="error-msg">${escapeHtml(d.error || 'Errore')}</div>`;
      return;
    }
    const s = d.summary || {};
    if (sumEl) {
      sumEl.innerHTML = `
        <div class="sum-card"><div class="sum-label">Zone Analizzate</div><div class="sum-val">${s.zone_analizzate || 0}</div></div>
        <div class="sum-card"><div class="sum-label">Alta Pressione</div><div class="sum-val neg">${s.zone_alta_pressione || 0}</div></div>
        <div class="sum-card"><div class="sum-label">Perdita Media (n)</div><div class="sum-val">${s.media_perdita_n_pct || 0}%</div></div>
        <div class="sum-card"><div class="sum-label">Perdita Media (€)</div><div class="sum-val neg">${s.media_perdita_eur_pct || 0}%</div></div>
        <div class="sum-card"><div class="sum-label">Valore Perso Tot.</div><div class="sum-val neg">${fmtEur(s.persi_eur)}</div></div>
        <div class="sum-card"><div class="sum-label">Concorrenti Mappati</div><div class="sum-val">${s.concorrenti_mappati_n || 0}</div></div>
        <div class="sum-card"><div class="sum-label">Concorrenti su Persi</div><div class="sum-val">${s.concorrenti_tracciati_n || 0}</div></div>
      `;
    }
    const infoEl = $('#gstats-active-info');
    if (infoEl) {
      infoEl.textContent = `Concorrenza & Pressione Zone · Solo preventivi definiti (Chiusi + Persi) · Incrociati con ${s.concorrenti_mappati_n || 0} concorrenti mappati · Ambito: ${d.scope || ''}`;
    }
    if (tbody) {
      tbody.innerHTML = (d.zones || []).map(z => {
        const bCls = z.pressure_level === 'ALTA' ? 'badge-err' : (z.pressure_level === 'MEDIA' ? 'badge-warn' : 'badge-ok');
        const mappedBadges = (z.mapped_competitors || []).map(mc => {
          const style = mc.matches_top_lost_material ? 'font-weight:700;text-decoration:underline' : '';
          const link = mc.url ? `<a href="${escapeHtml(mc.url)}" target="_blank" rel="noopener" style="${style}">${escapeHtml(mc.name)}</a>` : `<span style="${style}">${escapeHtml(mc.name)}</span>`;
          return link + (mc.matches_top_lost_material ? ' ★' : '');
        }).join(', ');
        const trackedPart = [z.top_competitor !== '—' ? `Perso a: ${escapeHtml(z.top_competitor)}` : '', z.top_reason !== '—' ? `Motivo: ${escapeHtml(z.top_reason)}` : ''].filter(Boolean).join(' · ');
        const qCity = encodeURIComponent(`parquet decking ${z.zone}`);
        const qCitySimple = encodeURIComponent(`${z.zone} parquet`);
        const searchLinks = [
          `<a href="https://www.google.com/search?q=${qCity}" target="_blank" rel="noopener" title="Cerca su Google">G</a>`,
          `<a href="https://www.google.com/maps/search/${qCity}" target="_blank" rel="noopener" title="Cerca su Google Maps">Maps</a>`,
          `<a href="https://www.facebook.com/search/pages/?q=${qCitySimple}" target="_blank" rel="noopener" title="Cerca pagine su Facebook">FB</a>`,
          `<a href="https://www.instagram.com/explore/tags/${encodeURIComponent(z.zone.toLowerCase().replace(/[^a-z0-9]/g, '') + 'parquet')}/" target="_blank" rel="noopener" title="Cerca su Instagram">IG</a>`
        ].join(' · ');
        return `
          <tr>
            <td><strong>${escapeHtml(z.zone)}</strong>${z.is_turistico ? ' <span title="Comune turistico/costiero: residenti sottostimano il mercato" style="font-size:10px">🏖️</span>' : ''}</td>
            <td>${z.popolazione ? Number(z.popolazione).toLocaleString('it-IT') : '—'}</td>
            <td>${z.chiuso_per_1k_ab !== null && z.chiuso_per_1k_ab !== undefined ? fmtEur(z.chiuso_per_1k_ab) : '—'}</td>
            <td class="${bCls}">${escapeHtml(z.pressure_level)} (${z.pressure_score})</td>
            <td>${z.definiti_n}</td>
            <td>${z.persi_n} (${z.loss_rate_n_pct}%)</td>
            <td class="neg">${fmtEur(z.persi_eur)} (${z.loss_rate_eur_pct}%)</td>
            <td>${fmtEur(z.avg_closed_eur)}</td>
            <td>${fmtEur(z.avg_lost_eur)}</td>
            <td>${z.price_pressure_ratio ? `${z.price_pressure_ratio}×` : '—'}</td>
            <td>${escapeHtml(z.top_lost_material)}</td>
            <td>${escapeHtml(z.top_lost_contact)}</td>
            <td style="font-size:11.5px">${mappedBadges || '—'}${trackedPart ? `<br/><span class="muted-small">${trackedPart}</span>` : ''}</td>
            <td style="white-space:nowrap;font-size:11.5px">${searchLinks}</td>
          </tr>
        `;
      }).join('') || '<tr><td colspan="12" class="muted-small">Nessuna zona trovata per i filtri selezionati.</td></tr>';
    }
    const compListEl = $('#cz-comp-list');
    if (compListEl) {
      const allMapped = d.mapped_competitors_all || [];
      compListEl.innerHTML = allMapped.length === 0
        ? 'Nessun concorrente mappato.'
        : allMapped.map(mc => `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid var(--border)">
              <span>
                <strong>${escapeHtml(mc.name)}</strong> (${escapeHtml(mc.zone)})
                ${(mc.specialties || []).length ? `· <code>${escapeHtml(mc.specialties.join(', '))}</code>` : ''}
                ${mc.notes ? `· ${escapeHtml(mc.notes)}` : ''}
                ${mc.url ? `· <a href="${escapeHtml(mc.url)}" target="_blank" rel="noopener">sito</a>` : ''}
              </span>
              <button type="button" class="btn-ghost cz-comp-del" data-id="${escapeHtml(mc.id)}" style="padding:2px 8px;font-size:11px">🗑️</button>
            </div>
          `).join('');
      compListEl.querySelectorAll('.cz-comp-del').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!confirm('Rimuovere questo concorrente dalla mappa?')) return;
          const del = await api(`/api/genesy/stats/concorrenza-zone/competitors/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
          if (del.ok) loadConcorrenzaZone();
        });
      });
    }
    reapplyGstatsDomTableSorts();
  } catch (err) {
    if (sumEl) sumEl.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

$('#cz-comp-add')?.addEventListener('click', async () => {
  const name = String($('#cz-comp-name')?.value || '').trim();
  const zone = String($('#cz-comp-zone')?.value || '').trim();
  if (!name || !zone) {
    alert('Inserisci almeno Nome concorrente e Comune sede.');
    return;
  }
  const res = await api('/api/genesy/stats/concorrenza-zone/competitors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      zone,
      areas: $('#cz-comp-areas')?.value || '',
      specialties: $('#cz-comp-spec')?.value || '',
      url: $('#cz-comp-url')?.value || '',
      notes: $('#cz-comp-notes')?.value || ''
    })
  });
  if (!res.ok) {
    alert(res.error || 'Errore salvataggio concorrente.');
    return;
  }
  ['#cz-comp-name', '#cz-comp-zone', '#cz-comp-areas', '#cz-comp-spec', '#cz-comp-url', '#cz-comp-notes'].forEach(sel => {
    const el = $(sel);
    if (el) el.value = '';
  });
  loadConcorrenzaZone();
});

let gstatsPrimaryState = { rows: [], summary: {} };
let gstatsSortState = { key: null, dir: 'desc' };

function renderGstatsPrimaryTable() {
  const { rows = [], summary: s = {} } = gstatsPrimaryState;
  const sortedRows = [...rows];
  if (gstatsSortState.key) {
    const k = gstatsSortState.key;
    const mult = gstatsSortState.dir === 'asc' ? 1 : -1;
    sortedRows.sort((a, b) => {
      if (k === 'label') {
        return String(a.label || '').localeCompare(String(b.label || ''), 'it', { sensitivity: 'base' }) * mult;
      }
      return (Number(a[k] || 0) - Number(b[k] || 0)) * mult;
    });
  }

  document.querySelectorAll('#gstats-primary-card thead th.gstats-sort-th').forEach(th => {
    const k = th.dataset.sortKey;
    if (!th.dataset.baseLabel) th.dataset.baseLabel = th.textContent.replace(/\s*[▲▼⇅]$/, '').trim();
    const arrow = gstatsSortState.key === k ? (gstatsSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
    th.textContent = `${th.dataset.baseLabel}${arrow}`;
  });

  const rowsHtml = sortedRows.map(r => `
    <tr>
      <td><strong>${escapeHtml(r.label)}</strong></td>
      <td>${r.fatti_n}</td>
      <td>${fmtEur(r.fatti_eur)}</td>
      <td class="badge-ok">${r.chiusi_n}</td>
      <td class="badge-ok">${fmtEur(r.chiusi_eur)}</td>
      <td>${r.aperti_n}</td>
      <td>${fmtEur(r.aperti_eur)}</td>
      <td class="neg">${r.persi_n}</td>
      <td class="neg">${fmtEur(r.persi_eur)}</td>
      <td>${r.conv_n_pct}%</td>
      <td><strong>${r.conv_eur_pct}%</strong></td>
      <td>${r.quota_chiuso_pct}%</td>
      <td>${fmtEur(r.ticket_medio_chiuso)}</td>
    </tr>
  `).join('');

  const totalRow = `
    <tr style="font-weight:700;background:rgba(255,255,255,0.06)">
      <td>TOTALE</td>
      <td>${s.fatti_n || 0}</td>
      <td>${fmtEur(s.fatti_eur)}</td>
      <td>${s.chiusi_n || 0}</td>
      <td>${fmtEur(s.chiusi_eur)}</td>
      <td>${s.aperti_n || 0}</td>
      <td>${fmtEur(s.aperti_eur)}</td>
      <td>${s.persi_n || 0}</td>
      <td>${fmtEur(s.persi_eur)}</td>
      <td>${s.conv_n_pct || 0}%</td>
      <td>${s.conv_eur_pct || 0}%</td>
      <td>100%</td>
      <td>${fmtEur(s.ticket_medio_chiuso)}</td>
    </tr>
  `;
  const primaryBody = $('#gstats-primary-body');
  if (primaryBody) {
    primaryBody.innerHTML = (rowsHtml || '<tr><td colspan="13" class="muted-small">Nessun dato per i filtri selezionati.</td></tr>') + (rowsHtml ? totalRow : '');
  }
  renderGstatsPrimaryChart(sortedRows);
  refreshGstatsPerTableChart($('#gstats-primary-card'));
}

const GSTATS_CHART_PALETTE = ['#22c55e', '#38bdf8', '#f59e0b', '#a855f7', '#ec4899', '#14b8a6', '#64748b'];

function fmtCompactEur(v) {
  const n = Number(v || 0);
  if (Math.abs(n) >= 1000000) return `${(n / 1000000).toFixed(2)}M €`;
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(1)}k €`;
  return `${n.toFixed(0)} €`;
}

function renderGstatsPrimaryChart(rows) {
  const el = $('#gstats-chart-primary');
  if (!el) return;
  const list = (Array.isArray(rows) ? rows : []).slice(0, 12);
  if (!list.length) {
    el.innerHTML = '<div class="muted-small" style="padding:18px 0">Nessun dato disponibile per il grafico.</div>';
    return;
  }
  const metric = $('#gstats-chart-metric')?.value || 'stacked_eur';
  const rowH = 26;
  const padTop = metric === 'stacked_eur' ? 24 : 8;
  const labelW = 140;
  const valW = 78;
  const svgW = 560;
  const barAreaW = svgW - labelW - valW - 12;
  const svgH = padTop + list.length * rowH + 8;

  if (metric === 'stacked_eur') {
    const maxTot = Math.max(1, ...list.map(r => (Number(r.chiusi_eur) || 0) + (Number(r.aperti_eur) || 0) + (Number(r.persi_eur) || 0)));
    const bars = list.map((r, i) => {
      const y = padTop + i * rowH;
      const ch = Math.max(0, Number(r.chiusi_eur) || 0);
      const ap = Math.max(0, Number(r.aperti_eur) || 0);
      const pe = Math.max(0, Number(r.persi_eur) || 0);
      const wCh = (ch / maxTot) * barAreaW;
      const wAp = (ap / maxTot) * barAreaW;
      const wPe = (pe / maxTot) * barAreaW;
      const tot = ch + ap + pe;
      const lbl = String(r.label || '-').slice(0, 20);
      return `
        <g>
          <text x="${labelW - 6}" y="${y + 16}" text-anchor="end" fill="#cbd5e1" font-size="11">${escapeHtml(lbl)}</text>
          <rect x="${labelW}" y="${y + 5}" width="${wCh.toFixed(1)}" height="15" rx="2" fill="#22c55e"><title>${escapeHtml(r.label)} · Chiuso: ${fmtEur(ch)}</title></rect>
          <rect x="${(labelW + wCh).toFixed(1)}" y="${y + 5}" width="${wAp.toFixed(1)}" height="15" fill="#38bdf8"><title>${escapeHtml(r.label)} · Aperto: ${fmtEur(ap)}</title></rect>
          <rect x="${(labelW + wCh + wAp).toFixed(1)}" y="${y + 5}" width="${wPe.toFixed(1)}" height="15" rx="2" fill="#f43f5e"><title>${escapeHtml(r.label)} · Perso: ${fmtEur(pe)}</title></rect>
          <text x="${(labelW + wCh + wAp + wPe + 6).toFixed(1)}" y="${y + 16}" fill="#94a3b8" font-size="10.5">${escapeHtml(fmtCompactEur(tot))}</text>
        </g>
      `;
    }).join('');
    el.innerHTML = `
      <svg viewBox="0 0 ${svgW} ${svgH}" style="width:100%;height:auto;display:block">
        <g font-size="10.5" fill="#94a3b8">
          <rect x="${labelW}" y="4" width="10" height="10" rx="2" fill="#22c55e"/><text x="${labelW + 14}" y="13">Chiuso</text>
          <rect x="${labelW + 66}" y="4" width="10" height="10" rx="2" fill="#38bdf8"/><text x="${labelW + 80}" y="13">Aperto</text>
          <rect x="${labelW + 130}" y="4" width="10" height="10" rx="2" fill="#f43f5e"/><text x="${labelW + 144}" y="13">Perso</text>
        </g>
        ${bars}
      </svg>
    `;
    return;
  }

  const isPct = metric === 'conv_eur_pct';
  const color = isPct ? '#38bdf8' : '#a855f7';
  const maxVal = isPct ? Math.max(100, ...list.map(r => Number(r[metric]) || 0)) : Math.max(1, ...list.map(r => Number(r[metric]) || 0));
  const bars = list.map((r, i) => {
    const y = padTop + i * rowH;
    const val = Math.max(0, Number(r[metric]) || 0);
    const w = (val / maxVal) * barAreaW;
    const lbl = String(r.label || '-').slice(0, 20);
    const valTxt = isPct ? `${val.toFixed(1)}%` : fmtCompactEur(val);
    return `
      <g>
        <text x="${labelW - 6}" y="${y + 16}" text-anchor="end" fill="#cbd5e1" font-size="11">${escapeHtml(lbl)}</text>
        <rect x="${labelW}" y="${y + 5}" width="${w.toFixed(1)}" height="15" rx="3" fill="${color}"><title>${escapeHtml(r.label)}: ${escapeHtml(valTxt)}</title></rect>
        <text x="${(labelW + w + 6).toFixed(1)}" y="${y + 16}" fill="#cbd5e1" font-size="10.5">${escapeHtml(valTxt)}</text>
      </g>
    `;
  }).join('');
  el.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" style="width:100%;height:auto;display:block">${bars}</svg>`;
}

function renderGstatsMonthlyChart(months) {
  const el = $('#gstats-chart-months');
  if (!el) return;
  const list = [...(Array.isArray(months) ? months : [])]
    .slice(0, 14)
    .sort((a, b) => String(a.label || '').localeCompare(String(b.label || '')));
  if (!list.length) {
    el.innerHTML = '<div class="muted-small" style="padding:18px 0">Nessun dato mensile disponibile.</div>';
    return;
  }
  const svgW = 560;
  const svgH = 240;
  const padL = 52;
  const padR = 36;
  const padT = 26;
  const padB = 34;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const maxEur = Math.max(1, ...list.map(m => Math.max(Number(m.fatti_eur) || 0, Number(m.chiusi_eur) || 0)));
  const slotW = plotW / list.length;
  const barW = Math.min(18, Math.max(6, (slotW - 6) / 2));

  const gridLines = [0, 0.5, 1].map(f => {
    const y = padT + plotH * (1 - f);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${svgW - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.16)" />
      <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="9.5">${escapeHtml(fmtCompactEur(maxEur * f))}</text>
    `;
  }).join('');

  const linePts = [];
  const bars = list.map((m, i) => {
    const cx = padL + i * slotW + slotW / 2;
    const hPrev = ((Number(m.fatti_eur) || 0) / maxEur) * plotH;
    const hCh = ((Number(m.chiusi_eur) || 0) / maxEur) * plotH;
    const yPrev = padT + plotH - hPrev;
    const yCh = padT + plotH - hCh;
    const convPct = Math.min(100, Math.max(0, Number(m.conv_eur_pct) || 0));
    const yLine = padT + plotH - (convPct / 100) * plotH;
    linePts.push({ x: cx, y: yLine, pct: convPct, label: m.label });
    const shortLbl = String(m.label || '').replace(/^20(\d{2})-/, '$1/');
    return `
      <g>
        <rect x="${(cx - barW - 1).toFixed(1)}" y="${yPrev.toFixed(1)}" width="${barW.toFixed(1)}" height="${hPrev.toFixed(1)}" rx="2" fill="rgba(148,163,184,0.45)"><title>${escapeHtml(m.label)} · Preventivato: ${fmtEur(m.fatti_eur)}</title></rect>
        <rect x="${(cx + 1).toFixed(1)}" y="${yCh.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCh.toFixed(1)}" rx="2" fill="#22c55e"><title>${escapeHtml(m.label)} · Chiuso: ${fmtEur(m.chiusi_eur)}</title></rect>
        <text x="${cx.toFixed(1)}" y="${svgH - 12}" text-anchor="middle" fill="#94a3b8" font-size="9.5">${escapeHtml(shortLbl)}</text>
      </g>
    `;
  }).join('');

  const polyPts = linePts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const dots = linePts.map(p => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3" fill="#f59e0b"><title>${escapeHtml(p.label)} · Conv. % (€): ${p.pct}%</title></circle>`).join('');

  el.innerHTML = `
    <svg viewBox="0 0 ${svgW} ${svgH}" style="width:100%;height:auto;display:block">
      <g font-size="10.5" fill="#94a3b8">
        <rect x="${padL}" y="5" width="10" height="10" rx="2" fill="rgba(148,163,184,0.5)"/><text x="${padL + 14}" y="14">Preventivato €</text>
        <rect x="${padL + 106}" y="5" width="10" height="10" rx="2" fill="#22c55e"/><text x="${padL + 120}" y="14">Chiuso €</text>
        <circle cx="${padL + 186}" cy="10" r="4" fill="#f59e0b"/><text x="${padL + 194}" y="14">Conv. % (€)</text>
      </g>
      ${gridLines}
      ${bars}
      ${linePts.length > 1 ? `<polyline fill="none" stroke="#f59e0b" stroke-width="2" points="${polyPts}" />` : ''}
      ${dots}
    </svg>
  `;
}

function renderGstatsDonutChart(el, items) {
  if (!el) return;
  const positives = (Array.isArray(items) ? items : []).filter(x => Number(x.chiusi_eur) > 0);
  if (!positives.length) {
    el.innerHTML = '<div class="muted-small" style="padding:18px 0">Nessun dato di chiuso € disponibile.</div>';
    return;
  }
  const sorted = [...positives].sort((a, b) => Number(b.chiusi_eur) - Number(a.chiusi_eur));
  const top = sorted.slice(0, 6);
  const rest = sorted.slice(6);
  if (rest.length > 0) {
    top.push({ label: 'Altro', chiusi_eur: rest.reduce((acc, x) => acc + Number(x.chiusi_eur || 0), 0) });
  }
  const total = top.reduce((acc, x) => acc + Number(x.chiusi_eur || 0), 0) || 1;
  const r = 56;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  const slices = top.map((it, idx) => {
    const val = Number(it.chiusi_eur || 0);
    const seg = (val / total) * circ;
    const color = GSTATS_CHART_PALETTE[idx % GSTATS_CHART_PALETTE.length];
    const pct = ((val / total) * 100).toFixed(1);
    const circle = `<circle cx="80" cy="80" r="${r}" fill="transparent" stroke="${color}" stroke-width="24" stroke-dasharray="${seg.toFixed(2)} ${(circ - seg).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 80 80)"><title>${escapeHtml(it.label)}: ${fmtEur(val)} (${pct}%)</title></circle>`;
    offset += seg;
    return { circle, color, label: it.label, val, pct };
  });

  el.innerHTML = `
    <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
      <svg viewBox="0 0 160 160" style="width:150px;height:150px;flex-shrink:0">
        ${slices.map(s => s.circle).join('')}
        <text x="80" y="77" text-anchor="middle" fill="#cbd5e1" font-size="10">Totale Chiuso</text>
        <text x="80" y="92" text-anchor="middle" fill="#f8fafc" font-size="11.5" font-weight="700">${escapeHtml(fmtCompactEur(total))}</text>
      </svg>
      <div style="flex:1;min-width:170px;display:grid;gap:5px;font-size:11.5px">
        ${slices.map(s => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span style="display:flex;align-items:center;gap:6px;min-width:0">
              <span style="width:10px;height:10px;border-radius:2px;background:${s.color};flex-shrink:0"></span>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.label)}</span>
            </span>
            <span style="white-space:nowrap"><strong>${escapeHtml(fmtCompactEur(s.val))}</strong> <span class="muted-small">(${s.pct}%)</span></span>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

$('#gstats-chart-metric')?.addEventListener('change', () => {
  renderGstatsPrimaryChart(gstatsPrimaryState.rows || []);
});

document.querySelectorAll('#gstats-primary-card thead th.gstats-sort-th').forEach(th => {
  th.addEventListener('click', () => {
    const k = th.dataset.sortKey;
    if (!k) return;
    if (gstatsSortState.key === k) {
      gstatsSortState.dir = gstatsSortState.dir === 'asc' ? 'desc' : 'asc';
    } else {
      gstatsSortState = { key: k, dir: k === 'label' ? 'asc' : 'desc' };
    }
    renderGstatsPrimaryTable();
  });
});

function parseGstatsCellVal(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '-' || s === '—') return { type: 'empty', val: null };
  const lead = s.split('/')[0].trim();
  if (/^[+-]?(?:€\s*)?\d[\d.,]*(?:\s*[%€])?(?:\s*(?:ab\.|k))?$/i.test(lead)) {
    let cleaned = lead.replace(/[€%\s]/g, '');
    if (cleaned.includes(',')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else if (/^\d{1,3}(\.\d{3})+$/.test(cleaned)) {
      cleaned = cleaned.replace(/\./g, '');
    }
    const n = parseFloat(cleaned);
    if (Number.isFinite(n)) return { type: 'num', val: n };
  }
  return { type: 'str', val: s };
}

function applyDomTableSort(table) {
  if (!table) return;
  const colIdx = Number(table.dataset.sortCol);
  const dir = table.dataset.sortDir || 'desc';
  const ths = Array.from(table.querySelectorAll('thead th'));
  ths.forEach((th, idx) => {
    if (!th.dataset.baseLabel) th.dataset.baseLabel = th.textContent.replace(/\s*[▲▼⇅]$/, '').trim();
    const arrow = Number.isInteger(colIdx) && colIdx === idx ? (dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
    th.textContent = `${th.dataset.baseLabel}${arrow}`;
  });
  if (!Number.isInteger(colIdx) || colIdx < 0) return;

  const tbody = table.querySelector('tbody');
  if (!tbody) return;
  const allRows = Array.from(tbody.querySelectorAll('tr'));
  const totalRows = [];
  const dataRows = [];
  for (const tr of allRows) {
    const firstTd = tr.querySelector('td');
    const firstTxt = firstTd ? firstTd.textContent.trim().toUpperCase() : '';
    if (!firstTd || firstTd.hasAttribute('colspan') || firstTxt === 'TOTALE') {
      totalRows.push(tr);
    } else {
      dataRows.push(tr);
    }
  }
  if (!dataRows.length) return;

  const mult = dir === 'asc' ? 1 : -1;
  dataRows.sort((trA, trB) => {
    const tdA = trA.children[colIdx];
    const tdB = trB.children[colIdx];
    const a = parseGstatsCellVal(tdA ? tdA.textContent : '');
    const b = parseGstatsCellVal(tdB ? tdB.textContent : '');
    if (a.type === 'empty' && b.type === 'empty') return 0;
    if (a.type === 'empty') return 1;
    if (b.type === 'empty') return -1;
    if (a.type === 'num' && b.type === 'num') return (a.val - b.val) * mult;
    return String(a.val).localeCompare(String(b.val), 'it', { sensitivity: 'base' }) * mult;
  });

  tbody.innerHTML = '';
  dataRows.forEach(tr => tbody.appendChild(tr));
  totalRows.forEach(tr => tbody.appendChild(tr));
  refreshGstatsPerTableChart(table.closest('.gstats-printable-card'));
}

function initGstatsDomTableSorting() {
  document.querySelectorAll('#gstats-concorrenza-panel table.data-table, #gstats-overview-panels table.data-table').forEach(table => {
    const ths = Array.from(table.querySelectorAll('thead th'));
    ths.forEach((th, idx) => {
      th.style.cursor = 'pointer';
      th.style.userSelect = 'none';
      if (!th.title) th.title = 'Ordina crescente/decrescente';
      if (!th.dataset.baseLabel) th.dataset.baseLabel = th.textContent.replace(/\s*[▲▼⇅]$/, '').trim();
      th.textContent = `${th.dataset.baseLabel} ⇅`;
      th.addEventListener('click', () => {
        const prevCol = Number(table.dataset.sortCol);
        if (Number.isInteger(prevCol) && prevCol === idx) {
          table.dataset.sortDir = table.dataset.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          table.dataset.sortCol = String(idx);
          table.dataset.sortDir = idx === 0 ? 'asc' : 'desc';
        }
        applyDomTableSort(table);
      });
    });
  });
}

function reapplyGstatsDomTableSorts() {
  document.querySelectorAll('#gstats-concorrenza-panel table.data-table, #gstats-overview-panels table.data-table').forEach(table => {
    applyDomTableSort(table);
  });
  refreshAllGstatsTableCharts();
}

function getGstatsTableNumericColumns(table) {
  const ths = Array.from(table.querySelectorAll('thead th'));
  const tbody = table.querySelector('tbody');
  const firstDataTr = tbody ? Array.from(tbody.querySelectorAll('tr')).find(tr => {
    const td = tr.querySelector('td');
    return td && !td.hasAttribute('colspan') && td.textContent.trim().toUpperCase() !== 'TOTALE';
  }) : null;
  const cols = [];
  ths.forEach((th, idx) => {
    if (idx === 0) return;
    const label = th.dataset.baseLabel || th.textContent.replace(/\s*[▲▼⇅]$/, '').trim();
    if (/cerca online|concorrenti mappati/i.test(label)) return;
    if (firstDataTr && firstDataTr.children[idx]) {
      const parsed = parseGstatsCellVal(firstDataTr.children[idx].textContent);
      if (parsed.type === 'str') return;
    }
    cols.push({ idx, label });
  });
  return cols;
}

function formatGstatsChartVal(v, colLabel) {
  const n = Number(v || 0);
  if (/€|ticket/i.test(colLabel) && !/%/.test(colLabel)) return fmtCompactEur(n);
  if (/%/.test(colLabel)) return `${n.toFixed(1)}%`;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function renderGstatsTableChartSvg(box, type, rows, colLabel) {
  if (!rows.length) {
    box.innerHTML = '<div class="muted-small" style="padding:10px 0">Nessun dato disponibile per il grafico.</div>';
    return;
  }
  const list = rows.slice(0, 12);
  if (type === 'donut') {
    const donutItems = list.map(r => ({ label: r.label, chiusi_eur: Math.max(0, r.val) }));
    const positives = donutItems.filter(x => x.chiusi_eur > 0);
    if (!positives.length) {
      box.innerHTML = '<div class="muted-small" style="padding:10px 0">Nessun valore positivo da mostrare a ciambella.</div>';
      return;
    }
    const sorted = [...positives].sort((a, b) => b.chiusi_eur - a.chiusi_eur);
    const top = sorted.slice(0, 6);
    const rest = sorted.slice(6);
    if (rest.length > 0) top.push({ label: 'Altro', chiusi_eur: rest.reduce((a, x) => a + x.chiusi_eur, 0) });
    const total = top.reduce((a, x) => a + x.chiusi_eur, 0) || 1;
    const r = 52;
    const circ = 2 * Math.PI * r;
    let offset = 0;
    const slices = top.map((it, idx) => {
      const seg = (it.chiusi_eur / total) * circ;
      const color = GSTATS_CHART_PALETTE[idx % GSTATS_CHART_PALETTE.length];
      const pct = ((it.chiusi_eur / total) * 100).toFixed(1);
      const valTxt = formatGstatsChartVal(it.chiusi_eur, colLabel);
      const circle = `<circle cx="74" cy="74" r="${r}" fill="transparent" stroke="${color}" stroke-width="22" stroke-dasharray="${seg.toFixed(2)} ${(circ - seg).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 74 74)"><title>${escapeHtml(it.label)}: ${escapeHtml(valTxt)} (${pct}%)</title></circle>`;
      offset += seg;
      return { circle, color, label: it.label, valTxt, pct };
    });
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
        <svg viewBox="0 0 148 148" style="width:140px;height:140px;flex-shrink:0">
          ${slices.map(s => s.circle).join('')}
          <text x="74" y="71" text-anchor="middle" fill="#cbd5e1" font-size="9.5">${escapeHtml(colLabel.slice(0, 16))}</text>
          <text x="74" y="85" text-anchor="middle" fill="#f8fafc" font-size="11" font-weight="700">${escapeHtml(formatGstatsChartVal(total, colLabel))}</text>
        </svg>
        <div style="flex:1;min-width:170px;display:grid;gap:4px;font-size:11.5px">
          ${slices.map(s => `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
              <span style="display:flex;align-items:center;gap:6px;min-width:0">
                <span style="width:10px;height:10px;border-radius:2px;background:${s.color};flex-shrink:0"></span>
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.label)}</span>
              </span>
              <span style="white-space:nowrap"><strong>${escapeHtml(s.valTxt)}</strong> <span class="muted-small">(${s.pct}%)</span></span>
            </div>
          `).join('')}
        </div>
      </div>
    `;
    return;
  }

  if (type === 'vbar') {
    const svgW = 560;
    const svgH = 220;
    const padL = 50;
    const padR = 14;
    const padT = 18;
    const padB = 42;
    const plotW = svgW - padL - padR;
    const plotH = svgH - padT - padB;
    const maxVal = Math.max(1, ...list.map(r => r.val));
    const slotW = plotW / list.length;
    const barW = Math.min(28, Math.max(8, slotW - 8));
    const grid = [0, 0.5, 1].map(f => {
      const y = padT + plotH * (1 - f);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${svgW - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.16)" /><text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="9.5">${escapeHtml(formatGstatsChartVal(maxVal * f, colLabel))}</text>`;
    }).join('');
    const bars = list.map((r, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const h = (Math.max(0, r.val) / maxVal) * plotH;
      const y = padT + plotH - h;
      const valTxt = formatGstatsChartVal(r.val, colLabel);
      const shortLbl = String(r.label || '-').slice(0, 10);
      return `
        <g>
          <rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="#38bdf8"><title>${escapeHtml(r.label)} · ${escapeHtml(colLabel)}: ${escapeHtml(valTxt)}</title></rect>
          <text x="${cx.toFixed(1)}" y="${svgH - 22}" text-anchor="middle" fill="#94a3b8" font-size="9">${escapeHtml(shortLbl)}</text>
          <text x="${cx.toFixed(1)}" y="${Math.max(11, y - 3).toFixed(1)}" text-anchor="middle" fill="#cbd5e1" font-size="9">${escapeHtml(valTxt)}</text>
        </g>
      `;
    }).join('');
    box.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" style="width:100%;height:auto;display:block">${grid}${bars}</svg>`;
    return;
  }

  // hbar
  const rowH = 24;
  const labelW = 140;
  const valW = 74;
  const svgW = 560;
  const barAreaW = svgW - labelW - valW - 10;
  const svgH = list.length * rowH + 10;
  const maxVal = Math.max(1, ...list.map(r => r.val));
  const bars = list.map((r, i) => {
    const y = 4 + i * rowH;
    const w = (Math.max(0, r.val) / maxVal) * barAreaW;
    const valTxt = formatGstatsChartVal(r.val, colLabel);
    const lbl = String(r.label || '-').slice(0, 20);
    return `
      <g>
        <text x="${labelW - 6}" y="${y + 15}" text-anchor="end" fill="#cbd5e1" font-size="11">${escapeHtml(lbl)}</text>
        <rect x="${labelW}" y="${y + 4}" width="${w.toFixed(1)}" height="14" rx="3" fill="#22c55e"><title>${escapeHtml(r.label)} · ${escapeHtml(colLabel)}: ${escapeHtml(valTxt)}</title></rect>
        <text x="${(labelW + w + 6).toFixed(1)}" y="${y + 15}" fill="#cbd5e1" font-size="10.5">${escapeHtml(valTxt)}</text>
      </g>
    `;
  }).join('');
  box.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" style="width:100%;height:auto;display:block">${bars}</svg>`;
}

function refreshGstatsPerTableChart(card) {
  if (!card) return;
  const typeSel = card.querySelector('.gstats-tbl-chart-type');
  const colSel = card.querySelector('.gstats-tbl-chart-col');
  const box = card.querySelector('.gstats-tbl-chart-box');
  const table = card.querySelector('table.data-table');
  if (!typeSel || !colSel || !box || !table) return;

  const type = typeSel.value || 'none';
  if (type === 'none') {
    box.classList.add('hidden');
    colSel.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const numCols = getGstatsTableNumericColumns(table);
  if (!numCols.length) {
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted-small">Nessuna colonna numerica disponibile per il grafico.</div>';
    return;
  }
  const prevCol = Number(colSel.value);
  colSel.innerHTML = numCols.map(c => `<option value="${c.idx}">${escapeHtml(c.label)}</option>`).join('');
  if (numCols.some(c => c.idx === prevCol)) {
    colSel.value = String(prevCol);
  } else {
    const pref = numCols.find(c => /chiuso\s*€/i.test(c.label)) || numCols.find(c => /€/.test(c.label)) || numCols[0];
    colSel.value = String(pref.idx);
  }
  colSel.classList.remove('hidden');
  box.classList.remove('hidden');

  const colIdx = Number(colSel.value);
  const colLabel = numCols.find(c => c.idx === colIdx)?.label || 'Valore';
  const tbody = table.querySelector('tbody');
  const rows = [];
  if (tbody) {
    for (const tr of Array.from(tbody.querySelectorAll('tr'))) {
      const firstTd = tr.querySelector('td');
      const firstTxt = firstTd ? firstTd.textContent.trim() : '';
      if (!firstTd || firstTd.hasAttribute('colspan') || firstTxt.toUpperCase() === 'TOTALE') continue;
      const cell = tr.children[colIdx];
      const parsed = parseGstatsCellVal(cell ? cell.textContent : '');
      rows.push({
        label: firstTxt,
        val: parsed.type === 'num' ? parsed.val : 0
      });
    }
  }
  renderGstatsTableChartSvg(box, type, rows, colLabel);
}

function refreshAllGstatsTableCharts() {
  document.querySelectorAll('#view-genesy-stats .gstats-printable-card').forEach(card => {
    if (card.querySelector('table.data-table')) refreshGstatsPerTableChart(card);
  });
}

function initGstatsPerTableCharts() {
  document.querySelectorAll('#view-genesy-stats .gstats-printable-card').forEach(card => {
    const table = card.querySelector('table.data-table');
    const printBtn = card.querySelector('.gstats-print-one');
    const tableWrap = card.querySelector('.table-wrap');
    if (!table || !printBtn || !tableWrap || card.querySelector('.gstats-tbl-chart-type')) return;

    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap';
    const typeSel = document.createElement('select');
    typeSel.className = 'gstats-tbl-chart-type';
    typeSel.style.cssText = 'font-size:11.5px;padding:2px 6px';
    typeSel.title = 'Mostra grafico per questa tabella';
    typeSel.innerHTML = `
      <option value="none">📊 Grafico: Off</option>
      <option value="hbar">📊 Barre orizzontali</option>
      <option value="vbar">📈 Barre verticali</option>
      <option value="donut">🍩 Ciambella</option>
    `;
    const colSel = document.createElement('select');
    colSel.className = 'gstats-tbl-chart-col hidden';
    colSel.style.cssText = 'font-size:11.5px;padding:2px 6px';
    colSel.title = 'Metrica da visualizzare nel grafico';

    const parent = printBtn.parentNode;
    parent.insertBefore(wrap, printBtn);
    wrap.appendChild(typeSel);
    wrap.appendChild(colSel);
    wrap.appendChild(printBtn);

    const chartBox = document.createElement('div');
    chartBox.className = 'gstats-tbl-chart-box hidden';
    chartBox.style.cssText = 'margin-bottom:10px;padding:8px;border:1px solid var(--border);border-radius:8px;background:rgba(255,255,255,0.02)';
    tableWrap.parentNode.insertBefore(chartBox, tableWrap);

    typeSel.addEventListener('change', () => refreshGstatsPerTableChart(card));
    colSel.addEventListener('change', () => refreshGstatsPerTableChart(card));
  });
}

initGstatsDomTableSorting();
initGstatsPerTableCharts();

async function loadGenesyStats() {
  const tab = getActiveGstatsTab();
  tab.hasSearched = true;
  renderGstatsChips();
  renderGstatsSearchTabs();

  if (gstatsCurrentMode === 'assistente_chiusura') {
    if ($('#gstats-concorrenza-panel')) $('#gstats-concorrenza-panel').classList.add('hidden');
    if ($('#gstats-charts-panel')) $('#gstats-charts-panel').classList.add('hidden');
    return loadAssistenteChiusura();
  }
  if (gstatsCurrentMode === 'concorrenza_zone') {
    if ($('#gstats-charts-panel')) $('#gstats-charts-panel').classList.add('hidden');
    return loadConcorrenzaZone();
  }
  if ($('#gstats-primary-card')) $('#gstats-primary-card').classList.remove('hidden');
  if ($('#gstats-charts-panel')) $('#gstats-charts-panel').classList.remove('hidden');
  if ($('#gstats-quotes-detail-card')) $('#gstats-quotes-detail-card').classList.remove('hidden');
  if ($('#gstats-chiusura-panel')) $('#gstats-chiusura-panel').classList.add('hidden');
  if ($('#gstats-concorrenza-panel')) $('#gstats-concorrenza-panel').classList.add('hidden');
  const params = gstatsBuildQueryParams();
  $('#gstats-summary').innerHTML = '<div class="muted-small">Caricamento reportistica da Genesy...</div>';
  try {
    const d = await api(`/api/genesy/stats/reportistica?${params.toString()}`);
    if (!d.ok) {
      $('#gstats-summary').innerHTML = `<div class="error-msg">${escapeHtml(d.error || 'Errore')}</div>`;
      return;
    }
    tab.cachedData = d;
    renderGenesyStatsResponse(d);
  } catch (err) {
    $('#gstats-summary').innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

function renderGenesyStatsResponse(d) {
  if ($('#gstats-primary-card')) $('#gstats-primary-card').classList.remove('hidden');
  if ($('#gstats-charts-panel')) $('#gstats-charts-panel').classList.remove('hidden');
  if ($('#gstats-quotes-detail-card')) $('#gstats-quotes-detail-card').classList.remove('hidden');
  renderGstatsChips();
  renderGstatsSearchTabs();
  const f = d.facets || {};
  gstatsPopulateSelect($('#gstats-year'), f.years, '+ Aggiungi anno', 'all');
  gstatsPopulateSelect($('#gstats-execution-year'), f.execution_years, '+ Anno esec.', 'all');
  gstatsPopulateSelect($('#gstats-agent'), f.agents, '+ Aggiungi venditore', 'all');
  gstatsPopulateSelect($('#gstats-zone'), f.zones, '+ Aggiungi zona', 'all');
  gstatsPopulateSelect($('#gstats-material'), f.materials, '+ Aggiungi materiale', 'all');
  gstatsPopulateSelect($('#gstats-contact'), f.contacts, '+ Aggiungi origine', 'all');
  gstatsPopulateSelect($('#gstats-job-type'), f.job_types, '+ Aggiungi tipo lavoro', 'all');

  const s = d.summary || {};
  $('#gstats-summary').innerHTML = `
    <div class="sum-card"><div class="sum-label">Preventivi (n)</div><div class="sum-val">${s.fatti_n || 0}</div></div>
    <div class="sum-card"><div class="sum-label">Preventivato €</div><div class="sum-val">${fmtEur(s.fatti_eur)}</div></div>
    <div class="sum-card"><div class="sum-label">Chiusi (n / €)</div><div class="sum-val badge-ok">${s.chiusi_n || 0} · ${fmtEur(s.chiusi_eur)}</div></div>
    <div class="sum-card"><div class="sum-label">Aperti (n / €)</div><div class="sum-val">${s.aperti_n || 0} · ${fmtEur(s.aperti_eur)}</div></div>
    <div class="sum-card"><div class="sum-label">Persi (n / €)</div><div class="sum-val neg">${s.persi_n || 0} · ${fmtEur(s.persi_eur)}</div></div>
    <div class="sum-card"><div class="sum-label">Conv. % (n / €)</div><div class="sum-val">${s.conv_n_pct || 0}% / ${s.conv_eur_pct || 0}%</div></div>
    <div class="sum-card"><div class="sum-label">Ticket Medio Chiuso</div><div class="sum-val">${fmtEur(s.ticket_medio_chiuso)}</div></div>
  `;

  const af = d.applied_filters || {};
  const statusLabels = { chiuso: 'Chiusi', sold: 'Chiusi', aperto: 'Aperti', open: 'Aperti', perso: 'Persi', lost: 'Persi' };
  const activeFilterParts = [];
  if (af.agent && af.agent !== 'all') activeFilterParts.push(`Venditore: ${af.agent}`);
  if (af.zone && af.zone !== 'all') activeFilterParts.push(`Zona: ${af.zone}`);
  if (af.material && af.material !== 'all') activeFilterParts.push(`Materiale: ${af.material}`);
  if (af.contact && af.contact !== 'all') activeFilterParts.push(`Origine: ${af.contact}`);
  if (af.job_type && af.job_type !== 'all') activeFilterParts.push(`Tipo: ${af.job_type}`);
  if (af.year && af.year !== 'all') activeFilterParts.push(`Anno: ${af.year}`);
  if (af.execution_year && af.execution_year !== 'all') activeFilterParts.push(`Anno esec.: ${af.execution_year}`);
  if (af.from || af.to) activeFilterParts.push(`Periodo: ${af.from || '...'} → ${af.to || '...'}`);
  if (af.min_eur !== null && af.min_eur !== undefined || af.max_eur !== null && af.max_eur !== undefined) {
    activeFilterParts.push(`Importo: ${af.min_eur ?? '0'}–${af.max_eur ?? '∞'}€`);
  }
  if (af.status && af.status !== 'all') activeFilterParts.push(`Stato: ${statusLabels[af.status] || af.status}`);
  if (af.decking_only) activeFilterParts.push('Solo Decking');
  if (af.q) activeFilterParts.push(`Ricerca: "${af.q}"`);
  const filtersSuffix = activeFilterParts.length > 0 ? ` — ${activeFilterParts.join(' · ')}` : '';
  const dimTitle = d.group_by_2 && d.group_by_2 !== d.group_by
    ? `${GSTATS_DIM_LABELS[d.group_by] || d.group_by} × ${GSTATS_DIM_LABELS[d.group_by_2] || d.group_by_2}`
    : (GSTATS_DIM_LABELS[d.group_by] || d.group_by);

  const infoEl = $('#gstats-active-info');
  if (infoEl) {
    infoEl.textContent = `${GSTATS_MODE_TITLES[d.mode] || d.mode} · Raggruppamento: ${dimTitle} · Preventivi filtrati: ${d.quotes_count || 0} · Ambito: ${d.scope || ''}${activeFilterParts.length > 0 ? ` · Filtri: ${activeFilterParts.join(', ')}` : ''}`;
  }

  const titleEl = $('#gstats-primary-title');
  if (titleEl) titleEl.textContent = `${GSTATS_MODE_TITLES[d.mode] || 'Dettaglio Report'} — per ${dimTitle}${filtersSuffix}`;
  const colEl = $('#gstats-primary-col');
  if (colEl) {
    colEl.dataset.baseLabel = dimTitle || 'Voce';
    colEl.textContent = colEl.dataset.baseLabel;
  }

  gstatsPrimaryState = { rows: Array.isArray(d.rows) ? d.rows : [], summary: s };
  renderGstatsPrimaryTable();

  const ovPanels = $('#gstats-overview-panels');
  if (ovPanels) ovPanels.style.display = d.mode === 'overview' ? '' : 'none';

  const b = d.breakdowns || {};
  const monthsCard = $('#gstats-chart-months-card');
  if (monthsCard) monthsCard.classList.toggle('hidden', !(b.by_month && b.by_month.length));
  const mixRow = $('#gstats-chart-mix-row');
  if (mixRow) mixRow.classList.toggle('hidden', d.mode !== 'overview');
  const chartTitleEl = $('#gstats-chart-primary-title');
  if (chartTitleEl) chartTitleEl.textContent = `📊 ${GSTATS_MODE_TITLES[d.mode] || 'Confronto Report'} — per ${dimTitle}`;
  renderGstatsMonthlyChart(b.by_month || []);
  if (d.mode === 'overview') {
    renderGstatsDonutChart($('#gstats-chart-materials'), b.by_material || []);
    renderGstatsDonutChart($('#gstats-chart-contacts'), b.by_contact || []);
  }
  if ($('#gstats-agents')) {
    $('#gstats-agents').innerHTML = (b.by_agent || []).map(a => `
      <tr data-gstats-dim="agent" data-gstats-val="${escapeHtml(a.key)}" style="cursor:pointer" title="Clicca per filtrare su questo venditore">
        <td><strong>${escapeHtml(a.label)}</strong></td>
        <td>${a.fatti_n}</td>
        <td>${a.chiusi_n}</td>
        <td>${a.persi_n}</td>
        <td>${a.conv_n_pct}% / ${a.conv_eur_pct}%</td>
        <td>${fmtEur(a.chiusi_eur)}</td>
      </tr>
    `).join('');
  }
  if ($('#gstats-months')) {
    $('#gstats-months').innerHTML = (b.by_month || []).slice(0, 12).map(m => `
      <tr>
        <td><code>${escapeHtml(m.label)}</code></td>
        <td>${m.fatti_n}</td>
        <td>${m.chiusi_n}</td>
        <td>${fmtEur(m.fatti_eur)}</td>
        <td>${fmtEur(m.chiusi_eur)}</td>
        <td>${m.conv_eur_pct}%</td>
      </tr>
    `).join('');
  }
  if ($('#gstats-zones')) {
    $('#gstats-zones').innerHTML = (b.by_zone || []).slice(0, 20).map(z => `
      <tr data-gstats-dim="zone" data-gstats-val="${escapeHtml(z.key)}" style="cursor:pointer" title="Clicca per filtrare su questa zona">
        <td>${escapeHtml(z.label)}</td>
        <td>${z.fatti_n}</td>
        <td>${z.chiusi_n}</td>
        <td>${z.persi_n}</td>
        <td>${fmtEur(z.chiusi_eur)}</td>
      </tr>
    `).join('');
  }
  if ($('#gstats-materials')) {
    $('#gstats-materials').innerHTML = (b.by_material || []).map(m => `
      <tr data-gstats-dim="material" data-gstats-val="${escapeHtml(m.key)}" style="cursor:pointer" title="Clicca per filtrare su questo materiale">
        <td>${escapeHtml(m.label)}</td>
        <td>${m.fatti_n}</td>
        <td>${m.chiusi_n}</td>
        <td>${fmtEur(m.chiusi_eur)}</td>
        <td>${m.quota_chiuso_pct}%</td>
      </tr>
    `).join('');
  }
  if ($('#gstats-contacts')) {
    $('#gstats-contacts').innerHTML = (b.by_contact || []).map(c => `
      <tr data-gstats-dim="contact" data-gstats-val="${escapeHtml(c.key)}" style="cursor:pointer" title="Clicca per filtrare su questa origine">
        <td>${escapeHtml(c.label)}</td>
        <td>${c.fatti_n}</td>
        <td>${c.chiusi_n}</td>
        <td>${c.persi_n}</td>
        <td>${fmtEur(c.fatti_eur)}</td>
        <td>${fmtEur(c.chiusi_eur)}</td>
        <td>${c.conv_eur_pct}%</td>
      </tr>
    `).join('');
  }
  const qDetailTitle = $('#gstats-quotes-detail-title');
  const qDetailBody = $('#gstats-quotes-detail-body');
  if (qDetailTitle && qDetailBody) {
    const sample = Array.isArray(d.quotes_sample) ? d.quotes_sample : [];
    const totalFiltered = Number(d.quotes_count || sample.length);
    qDetailTitle.textContent = `📄 Dettaglio Singoli Preventivi Filtrati (mostrati ${sample.length} su ${totalFiltered})`;
    qDetailBody.innerHTML = sample.map(q => {
      const cls = q.bucket === 'chiuso' ? 'badge-ok' : (q.bucket === 'perso' ? 'neg' : '');
      const code = q.quote_code || (q.number ? `#${q.number}` : '-');
      return `
        <tr>
          <td><code>${escapeHtml(code)}</code></td>
          <td>${escapeHtml(q.date || '-')}</td>
          <td><strong>${escapeHtml(q.cliente || '-')}</strong></td>
          <td>${escapeHtml(q.agent || '-')}</td>
          <td>${escapeHtml(q.zone || '-')}</td>
          <td>${escapeHtml(q.material || '-')}</td>
          <td>${escapeHtml(q.contact || '-')}</td>
          <td class="${cls}">${escapeHtml(q.status || '-')}</td>
          <td><strong>${fmtEur(q.value)}</strong></td>
        </tr>
      `;
    }).join('');
  }
  reapplyGstatsDomTableSorts();
}

document.querySelectorAll('.gstats-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    gstatsCurrentMode = btn.dataset.mode || 'overview';
    document.querySelectorAll('.gstats-mode-btn').forEach(b => {
      b.classList.toggle('btn-primary', b === btn);
      b.classList.toggle('btn-ghost', b !== btn);
    });
    if ($('#gstats-groupby')) $('#gstats-groupby').value = '';
    loadGenesyStats();
  });
});

$('#gstats-refresh')?.addEventListener('click', loadGenesyStats);
$('#gstats-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadGenesyStats(); });
$('#gstats-sede')?.addEventListener('change', loadGenesyStats);
$('#gstats-groupby')?.addEventListener('change', loadGenesyStats);
$('#gstats-groupby2')?.addEventListener('change', loadGenesyStats);
$('#gstats-decking')?.addEventListener('change', loadGenesyStats);
$('#gstats-min-eur')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadGenesyStats(); });
$('#gstats-max-eur')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadGenesyStats(); });

[
  ['#gstats-year', 'year'],
  ['#gstats-execution-year', 'execution_year'],
  ['#gstats-agent', 'agent'],
  ['#gstats-zone', 'zone'],
  ['#gstats-material', 'material'],
  ['#gstats-contact', 'contact'],
  ['#gstats-job-type', 'job_type'],
  ['#gstats-status', 'status']
].forEach(([selId, field]) => {
  $(selId)?.addEventListener('change', (e) => {
    const val = e.target.value;
    const tab = getActiveGstatsTab();
    if (val === 'all') {
      tab.multi[field] = [];
      loadGenesyStats();
    } else {
      e.target.value = 'all';
      addGstatsMultiFilter(field, val);
    }
  });
});

$('#view-genesy-stats')?.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-gstats-dim][data-gstats-val]');
  if (!tr) return;
  addGstatsMultiFilter(tr.dataset.gstatsDim, tr.dataset.gstatsVal);
});

$('#gstats-reset')?.addEventListener('click', () => {
  const tab = getActiveGstatsTab();
  for (const field of Object.keys(tab.multi)) tab.multi[field] = [];
  tab.scalars = {
    sede: 'romagna',
    q: '',
    from: '',
    to: '',
    min_eur: '',
    max_eur: '',
    groupBy: '',
    groupBy2: '',
    decking: false
  };
  syncDomFromGstatsTab(tab);
  loadGenesyStats();
});

$('#gstats-export')?.addEventListener('click', () => {
  const params = gstatsBuildQueryParams();
  window.open(`/api/genesy/stats/reportistica/export.xlsx?${params.toString()}`, '_blank');
});

function gstatsPrintCards(cards) {
  const visibleCards = (cards || []).filter(c => c && c.offsetParent !== null);
  if (visibleCards.length === 0) {
    alert('Seleziona almeno una tabella visibile da stampare.');
    return;
  }

  const infoText = $('#gstats-active-info')?.textContent || '';
  const summaryHtml = Array.from(document.querySelectorAll('#gstats-summary .sum-card'))
    .map(el => {
      const label = el.querySelector('.sum-label')?.textContent || '';
      const val = el.querySelector('.sum-val')?.textContent || '';
      return `<div class="kpi"><span class="kpi-l">${escapeHtml(label)}</span><strong>${escapeHtml(val)}</strong></div>`;
    }).join('');

  const sectionsHtml = visibleCards.map(card => {
    const title = card.querySelector('h3')?.textContent || 'Tabella';
    const table = card.querySelector('table');
    if (!table) return '';
    return `<section class="print-block"><h2>${escapeHtml(title)}</h2>${table.outerHTML}</section>`;
  }).join('');

  const win = window.open('', '_blank', 'width=1100,height=800');
  if (!win) {
    alert('Popup bloccato dal browser: consenti i popup per stampare.');
    return;
  }

  win.document.write(`<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8" />
<title>Stampa Reportistica Genesy — Nexus</title>
<style>
  @page { size: landscape; margin: 12mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; background: #fff; margin: 0; font-size: 11px; }
  header { border-bottom: 2px solid #1e3a5f; padding-bottom: 8px; margin-bottom: 12px; }
  header h1 { margin: 0 0 4px 0; font-size: 16px; color: #1e3a5f; }
  header .meta { color: #444; font-size: 10.5px; }
  .kpis { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  .kpi { border: 1px solid #cbd5e1; border-radius: 4px; padding: 5px 9px; min-width: 115px; }
  .kpi-l { display: block; font-size: 9px; color: #555; text-transform: uppercase; }
  .kpi strong { font-size: 12px; color: #111; }
  .print-block { margin-bottom: 16px; page-break-inside: avoid; }
  h2 { font-size: 13px; color: #1e3a5f; margin: 0 0 6px 0; }
  table { width: 100%; border-collapse: collapse; font-size: 10px; }
  th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; }
  th { background: #1e3a5f; color: #fff; font-weight: 600; }
  tr:nth-child(even) td { background: #f8fafc; }
  .badge-ok { color: #15803d; font-weight: 600; }
  .neg { color: #b91c1c; }
  code { font-family: monospace; }
</style>
</head>
<body>
  <header>
    <h1>Nexus — Reportistica Genesy</h1>
    <div class="meta">${escapeHtml(infoText)} · Stampato il ${new Date().toLocaleString('it-IT')}</div>
  </header>
  ${summaryHtml ? `<div class="kpis">${summaryHtml}</div>` : ''}
  ${sectionsHtml}
</body>
</html>`);
  win.document.close();
  win.focus();
  setTimeout(() => { win.print(); }, 250);
}

$('#gstats-print')?.addEventListener('click', () => {
  const selected = Array.from(document.querySelectorAll('#view-genesy-stats .gstats-printable-card'))
    .filter(card => card.querySelector('.gstats-print-check')?.checked);
  gstatsPrintCards(selected);
});

document.querySelectorAll('#view-genesy-stats .gstats-print-one').forEach(btn => {
  btn.addEventListener('click', () => {
    const card = btn.closest('.gstats-printable-card');
    if (card) gstatsPrintCards([card]);
  });
});

function buildGstatsAiPrompt(userQuestion, includeSnapshot = false) {
  const tab = getActiveGstatsTab();
  saveDomToGstatsTab(tab);
  const filters = [`sede=${tab.scalars.sede || 'romagna'}`];
  for (const [field, label] of Object.entries(GSTATS_MULTI_LABELS)) {
    const arr = tab.multi[field] || [];
    if (arr.length) filters.push(`${field}=${arr.join(',')}`);
  }
  if (tab.scalars.from || tab.scalars.to) filters.push(`from=${tab.scalars.from || ''}, to=${tab.scalars.to || ''}`);
  if (tab.scalars.min_eur || tab.scalars.max_eur) filters.push(`min_eur=${tab.scalars.min_eur || ''}, max_eur=${tab.scalars.max_eur || ''}`);
  if (tab.scalars.groupBy) filters.push(`groupBy=${tab.scalars.groupBy}`);
  if (tab.scalars.groupBy2) filters.push(`groupBy2=${tab.scalars.groupBy2}`);
  if (tab.scalars.decking) filters.push('decking_only=true');
  if (tab.scalars.q) filters.push(`q="${tab.scalars.q}"`);

  if (!includeSnapshot) {
    const isFollowUp = Array.isArray(tab.aiHistory) && tab.aiHistory.length > 0;
    if (isFollowUp) {
      return `Domanda di approfondimento sulla tua risposta precedente (filtri scheda: ${filters.join('; ')}).
ISTRUZIONE:
- Se l'utente chiede di analizzare, riassumere, confrontare o commentare i risultati già mostrati nella risposta precedente (es. "esegui analisi"), rispondi direttamente analizzando quei dati (importi, agenti, timeline, rischi/opportunità) SENZA ripetere la tabella grezza né richiamare lo stesso tool.
- Richiama un tool solo se l'utente chiede dati nuovi non presenti nella risposta precedente.

Richiesta utente: ${userQuestion}`;
    }
    return `Sei nell'area Statistiche Genesy (filtri attivi nella scheda: ${filters.join('; ')}).
ISTRUZIONE OBBLIGATORIA:
1. Rispondi SOLO ed ESCLUSIVAMENTE alla domanda specifica dell'utente in modo diretto e preciso.
2. NON generare un'analisi generale dei KPI se l'utente non l'ha chiesta.
3. Per elencare singoli preventivi (es. chiusi/aperti, per anno esecuzione, cliente, ecc.) CHIAMA il tool search_preventivi_genesy (es. con status="Chiuso", execution_year="2027", sede="${tab.scalars.sede || 'romagna'}").
4. Per conteggi, somme o incroci aggregati CHIAMA il tool get_reportistica_budget con i parametri richiesti.

Domanda utente: ${userQuestion}`;
  }

  const d = tab.cachedData;
  let dataSnap = '';
  if (d && d.summary) {
    const s = d.summary;
    const topRows = (d.rows || []).slice(0, 25).map(r =>
      `- ${r.label}: ${r.fatti_n} prev (${fmtEur(r.fatti_eur)}), chiusi ${r.chiusi_n} (${fmtEur(r.chiusi_eur)}), aperti ${r.aperti_n} (${fmtEur(r.aperti_eur)}), persi ${r.persi_n} (${fmtEur(r.persi_eur)}), conv ${r.conv_eur_pct}%`
    ).join('\n');
    dataSnap = `\nDati attualmente visualizzati (${d.quotes_count || 0} preventivi filtrati):\nTOTALE: ${s.fatti_n} prev (${fmtEur(s.fatti_eur)}), Chiusi ${s.chiusi_n} (${fmtEur(s.chiusi_eur)}), Aperti ${s.aperti_n} (${fmtEur(s.aperti_eur)}), Persi ${s.persi_n} (${fmtEur(s.persi_eur)}), Conv ${s.conv_n_pct}% n / ${s.conv_eur_pct}% €, Ticket medio ${fmtEur(s.ticket_medio_chiuso)}.\nDettaglio per ${d.group_by}${d.group_by_2 ? ' x ' + d.group_by_2 : ''}:\n${topRows}`;
  }

  return `Contesto Statistiche Genesy (${GSTATS_MODE_TITLES[tab.mode] || tab.mode}, filtri attivi: ${filters.join('; ')}).${dataSnap}\n\nDomanda utente: ${userQuestion}`;
}

async function askGstatsAi(questionText, { includeSnapshot = false } = {}) {
  const cleanQ = String(questionText || '').trim();
  if (!cleanQ) return;
  const tab = getActiveGstatsTab();
  const box = $('#gstats-ai-answer-box');
  const body = $('#gstats-ai-answer-body');
  const askBtn = $('#gstats-ai-ask');
  const qInput = $('#gstats-ai-query');
  if (!box || !body) return;

  box.classList.remove('hidden');
  body.innerHTML = '<div class="muted-small">Analisi in corso con gemini-3.5-flash-lite...</div>';
  if (askBtn) { askBtn.disabled = true; askBtn.textContent = 'Analizzo...'; }
  if (qInput) qInput.disabled = true;

  try {
    const prompt = buildGstatsAiPrompt(cleanQ, includeSnapshot);
    const historyToSend = includeSnapshot ? [] : (tab.aiHistory || []).filter(m => !String(m.text || '').startsWith('Fai un’analisi concettuale'));
    const res = await api('/api/query', {
      method: 'POST',
      body: JSON.stringify({ question: prompt, history: historyToSend })
    });
    const answer = (res.warning ? `> ⚠️ ${res.warning}\n\n` : '') + (res.answer || 'Nessuna risposta.');
    tab.aiHistory = includeSnapshot ? [] : [...historyToSend.slice(-4), { role: 'user', text: cleanQ }, { role: 'assistant', text: answer }];
    tab.lastAiAnswer = answer;
    body.innerHTML = renderMarkdown(answer);
  } catch (err) {
    body.innerHTML = `<div class="error-msg">Errore AI: ${escapeHtml(err.message)}</div>`;
  } finally {
    if (askBtn) { askBtn.disabled = false; askBtn.textContent = '✨ Chiedi AI'; }
    if (qInput) { qInput.disabled = false; qInput.focus(); }
  }
}

$('#gstats-ai-ask')?.addEventListener('click', () => {
  const val = $('#gstats-ai-query')?.value || '';
  if (val.trim()) askGstatsAi(val);
});

$('#gstats-ai-query')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const val = $('#gstats-ai-query')?.value || '';
    if (val.trim()) askGstatsAi(val);
  }
});

$('#gstats-ai-close')?.addEventListener('click', () => {
  const tab = getActiveGstatsTab();
  tab.lastAiAnswer = '';
  tab.aiHistory = [];
  $('#gstats-ai-answer-box')?.classList.add('hidden');
});

$('#gstats-ai-analyze-results')?.addEventListener('click', () => {
  const tab = getActiveGstatsTab();
  if (Array.isArray(tab.aiHistory) && tab.aiHistory.length > 0) {
    askGstatsAi('Analizza nel dettaglio i risultati appena estratti: distribuzione per importi, venditori, timeline/date, anomalie e 3-5 azioni operative concrete.');
  } else {
    $('#gstats-ai-analysis')?.click();
  }
});

$('#gstats-ai-analysis')?.addEventListener('click', () => {
  const tab = getActiveGstatsTab();
  let goalText = 'Fai un’analisi concettuale e operativa di questi dati filtrati: evidenzia punti di forza, criticità, confronto conversione numero vs importo e dai 3-5 consigli operativi concreti.';
  if (tab.mode === 'concorrenza_zone') {
    goalText = 'Analizza la pressione competitiva delle zone selezionate e dai 3-5 azioni concrete per contrastare la concorrenza.';
  } else if (tab.mode === 'assistente_chiusura') {
    goalText = 'Analizza i preventivi aperti selezionati in ordine di priorità e suggerisci le mosse operative migliori per chiuderli.';
  }
  askGstatsAi(goalText, { includeSnapshot: true });
});

let appnoteCurrentQuote = null;
let appnoteMediaRecorder = null;
let appnoteRecordedChunks = [];
let appnoteRecordedBlob = null;
let appnoteWakeLock = null;

function stopAppnoteRecording() {
  if (appnoteMediaRecorder && appnoteMediaRecorder.state !== 'inactive') {
    appnoteMediaRecorder.stop();
  }
  if (appnoteWakeLock) {
    appnoteWakeLock.release().catch(() => {});
    appnoteWakeLock = null;
  }
  const btn = $('#appnote-rec-btn');
  if (btn) btn.textContent = '🎙️ Registra nota rapida';
}

function openAppnoteModal(it) {
  appnoteCurrentQuote = it;
  appnoteRecordedBlob = null;
  appnoteRecordedChunks = [];
  if ($('#appnote-modal-title')) $('#appnote-modal-title').textContent = `🎙️ Appuntamento — ${it.cliente} (${it.quote_code || '#' + (it.number || '')})`;
  if ($('#appnote-text')) $('#appnote-text').value = '';
  if ($('#appnote-file')) $('#appnote-file').value = '';
  if ($('#appnote-status')) $('#appnote-status').textContent = '';
  if ($('#appnote-rec-status')) $('#appnote-rec-status').textContent = '';
  $('#appnote-modal')?.classList.remove('hidden');
}

function closeAppnoteModal() {
  stopAppnoteRecording();
  $('#appnote-modal')?.classList.add('hidden');
}

$('#appnote-close')?.addEventListener('click', closeAppnoteModal);
$('#appnote-cancel')?.addEventListener('click', closeAppnoteModal);

$('#appnote-rec-btn')?.addEventListener('click', async () => {
  const btn = $('#appnote-rec-btn');
  const st = $('#appnote-rec-status');
  if (appnoteMediaRecorder && appnoteMediaRecorder.state === 'recording') {
    stopAppnoteRecording();
    if (st) st.textContent = 'Registrazione completata.';
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    if (st) st.textContent = 'Microfono browser non disponibile: usa Carica file.';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (navigator.wakeLock?.request) {
      appnoteWakeLock = await navigator.wakeLock.request('screen').catch(() => null);
    }
    appnoteRecordedChunks = [];
    appnoteRecordedBlob = null;
    appnoteMediaRecorder = new MediaRecorder(stream);
    appnoteMediaRecorder.ondataavailable = e => {
      if (e.data && e.data.size > 0) appnoteRecordedChunks.push(e.data);
    };
    appnoteMediaRecorder.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      appnoteRecordedBlob = new Blob(appnoteRecordedChunks, { type: appnoteMediaRecorder.mimeType || 'audio/webm' });
      if (st) st.textContent = `Audio pronto (${Math.round(appnoteRecordedBlob.size / 1024)} KB).`;
    };
    appnoteMediaRecorder.start();
    if (btn) btn.textContent = '⏹️ Ferma registrazione';
    if (st) st.textContent = 'In registrazione... (tieni lo schermo acceso)';
  } catch (err) {
    if (st) st.textContent = `Errore microfono: ${err.message}`;
  }
});

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

$('#appnote-submit')?.addEventListener('click', async () => {
  if (!appnoteCurrentQuote) return;
  const st = $('#appnote-status');
  const submitBtn = $('#appnote-submit');
  const textVal = String($('#appnote-text')?.value || '').trim();
  const fileEl = $('#appnote-file');
  const file = fileEl?.files?.[0] || null;

  let payload = {
    quote_key: appnoteCurrentQuote.quote_code || appnoteCurrentQuote.id,
    quote_id: appnoteCurrentQuote.id,
    cliente: appnoteCurrentQuote.cliente,
    text: textVal
  };

  if (submitBtn) submitBtn.disabled = true;
  if (st) st.textContent = 'Preparazione e analisi AI in corso...';

  try {
    if (file) {
      payload.source_filename = file.name;
      if (/\.(txt|md)$/i.test(file.name) || (file.type || '').startsWith('text/')) {
        const fText = await file.text();
        payload.text = [payload.text, fText].filter(Boolean).join('\n\n');
      } else {
        payload.audio_base64 = await blobToBase64(file);
        payload.audio_mime = file.type || 'audio/mp4';
      }
    } else if (appnoteRecordedBlob) {
      payload.source_filename = 'nota_vocale_browser.webm';
      payload.audio_base64 = await blobToBase64(appnoteRecordedBlob);
      payload.audio_mime = appnoteRecordedBlob.type || 'audio/webm';
    }

    if (!payload.text && !payload.audio_base64) {
      if (st) st.innerHTML = '<span class="badge-err">Registra una nota, carica un file oppure inserisci del testo.</span>';
      if (submitBtn) submitBtn.disabled = false;
      return;
    }

    const res = await api('/api/genesy/stats/assistente-chiusura/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (submitBtn) submitBtn.disabled = false;
    if (!res.ok) {
      if (st) st.innerHTML = `<span class="badge-err">${escapeHtml(res.error || 'Errore analisi')}</span>`;
      return;
    }
    closeAppnoteModal();
    loadAssistenteChiusura();
  } catch (err) {
    if (submitBtn) submitBtn.disabled = false;
    if (st) st.innerHTML = `<span class="badge-err">${escapeHtml(err.message)}</span>`;
  }
});

let gcRowsCache = [];
let gcPopupCommessa = null;
let gcPriceTarget = null;
let gcForceExcelRefresh = false;

function bindGcCostActionButtons(containerEl) {
  if (!containerEl) return;
  containerEl.querySelectorAll('.gc-btn-find-price').forEach(btn => {
    btn.addEventListener('click', () => {
      const src = btn.dataset.source || 'all';
      gcPriceTarget = { kind: 'cost', description: btn.dataset.desc, code: btn.dataset.code || '' };
      if ($('#gc-price-query')) $('#gc-price-query').value = btn.dataset.desc;
      if ($('#gc-price-source')) $('#gc-price-source').value = src;
      if ($('#gc-price-supplier')) $('#gc-price-supplier').value = '';
      const lbl = src === 'listino' ? 'Ricerca in Listino Inventario' : (src === 'fatture' ? 'Ricerca Fattura' : 'Target');
      if ($('#gc-price-target-label')) $('#gc-price-target-label').innerHTML = `${lbl} per: <strong>${escapeHtml(btn.dataset.desc)}</strong>`;
      runGcPriceSearch();
    });
  });

  containerEl.querySelectorAll('.gc-btn-apply-alt').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!gcPopupCommessa) return;
      const saveRes = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(gcPopupCommessa.commessa_key)}/conteggio-x/set-price`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'cost',
          description: btn.dataset.desc,
          price: Number(btn.dataset.price || 0)
        })
      });
      if (saveRes.ok) {
        gcForceExcelRefresh = true;
        await loadGcConteggioPreview(gcPopupCommessa.commessa_key);
      }
    });
  });

  containerEl.querySelectorAll('.gc-btn-search-alt').forEach(btn => {
    btn.addEventListener('click', () => {
      gcPriceTarget = { kind: 'cost', description: btn.dataset.desc, code: '' };
      if ($('#gc-price-query')) $('#gc-price-query').value = btn.dataset.query || btn.dataset.desc;
      if ($('#gc-price-source')) $('#gc-price-source').value = 'fatture';
      if ($('#gc-price-target-label')) $('#gc-price-target-label').innerHTML = `Ricerca fattura per: <strong>${escapeHtml(btn.dataset.desc)}</strong>`;
      runGcPriceSearch();
    });
  });
}

function renderGcCostRowCells(c, fmtUnit) {
  const hasCost = c.unit_cost !== '' && c.unit_cost !== null && c.unit_cost !== undefined;
  const qtyNum = Number(c.qty || 0);
  const rowTot = hasCost ? qtyNum * Number(c.unit_cost) : 0;
  const alts = Array.isArray(c.alternatives) ? c.alternatives : [];
  const altsHtml = alts.length > 0
    ? `<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;align-items:center">
        <span class="muted-small" style="font-size:10px">Alternative:</span>
        ${alts.map(a => {
          const mprTag = a.kind === 'catalogo_mpr' ? ' · MPR obsoleto' : '';
          return a.price > 0
            ? `<button type="button" class="btn-ghost gc-btn-apply-alt" data-desc="${escapeHtml(c.description)}" data-price="${Number(a.price)}" title="${escapeHtml(a.source || '')} — ${escapeHtml(a.description || '')}" style="font-size:10px;padding:1px 6px;border:1px solid var(--border)">Usa ${a.code ? escapeHtml(a.code) + ' · ' : ''}<strong>${fmtUnit(a.price)}</strong>${mprTag}</button>`
            : `<button type="button" class="btn-ghost gc-btn-search-alt" data-desc="${escapeHtml(c.description)}" data-query="${escapeHtml(a.code || a.description || c.description)}" title="${escapeHtml(a.source || '')} (senza prezzo — clicca per cercare fattura)" style="font-size:10px;padding:1px 6px;opacity:0.85">${escapeHtml(a.code || a.description || '')} (0 €${mprTag})</button>`;
        }).join('')}
      </div>`
    : '';
  return { hasCost, rowTot, altsHtml };
}

async function loadGcConteggioPreview(commessaKey) {
  const ocTbody = $('#gc-cx-oc-tbody');
  const ocTitle = $('#gc-cx-oc-title');
  const ocLinks = $('#gc-cx-oc-links');
  const ocExcludedWrap = $('#gc-cx-oc-excluded-wrap');
  const ddtTbody = $('#gc-cx-ddt-tbody');
  const ddtTfoot = $('#gc-cx-ddt-tfoot');
  const ddtLinks = $('#gc-cx-ddt-links');
  const otherWrap = $('#gc-cx-other-costs-wrap');
  const tbody = $('#gc-cx-costs-tbody');
  const tfoot = $('#gc-cx-costs-tfoot');
  const totBar = $('#gc-cx-totals-bar');
  const conflictsBox = $('#gc-cx-conflicts-box');
  if (ocTbody) ocTbody.innerHTML = '<tr><td colspan="6" class="muted-small">Caricamento OC...</td></tr>';
  if (ddtTbody) ddtTbody.innerHTML = '<tr><td colspan="7" class="muted-small">Caricamento DDT...</td></tr>';
  if (ddtTfoot) ddtTfoot.innerHTML = '';
  if (tbody) tbody.innerHTML = '';
  if (tfoot) tfoot.innerHTML = '';
  if (totBar) totBar.textContent = '';
  if (ocExcludedWrap) ocExcludedWrap.innerHTML = '';
  if (conflictsBox) { conflictsBox.classList.add('hidden'); conflictsBox.innerHTML = ''; }
  try {
    const d = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(commessaKey)}/conteggio-x/preview`);
    if (!d.ok) {
      if (ddtTbody) ddtTbody.innerHTML = `<tr><td colspan="7" class="error-msg">${escapeHtml(d.error || 'Errore')}</td></tr>`;
      return;
    }
    const previewWrap = $('#gc-cx-preview-wrap');
    if (previewWrap) {
      previewWrap.classList.toggle('hidden', d.is_admin === false);
    }
    if (d.is_admin === false) {
      return;
    }
    const supSel = $('#gc-price-supplier');
    if (supSel && Array.isArray(d.suppliers)) {
      const prevSup = supSel.value || '';
      supSel.innerHTML = '<option value="">Tutti i fornitori</option>';
      d.suppliers.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s;
        opt.textContent = s;
        supSel.appendChild(opt);
      });
      if (prevSup) supSel.value = prevSup;
    }

    const fmtUnit = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return '-';
      return n < 1 && n > 0 ? `${n.toFixed(4)} €` : `${n.toFixed(2)} €`;
    };

    // 1. TABELLA OC (o più OC accorpate)
    const ocDocs = Array.isArray(d.oc_docs) ? d.oc_docs : [];
    const ocRowsAll = Array.isArray(d.oc_rows) ? d.oc_rows : [];
    const activeOcRows = ocRowsAll.filter(r => !r.excluded);
    const excludedOcRows = ocRowsAll.filter(r => r.excluded);

    if (ocTitle) {
      ocTitle.textContent = ocDocs.length > 1
        ? `1. Ordini Cliente Accorpati (${ocDocs.length} OC)`
        : '1. Ordine Cliente (OC)';
    }
    if (ocLinks) {
      ocLinks.innerHTML = ocDocs.length > 0
        ? ocDocs.map(od => fmtDocLink(`OC ${od.doc_number || ''}`.trim() + (od.doc_date ? ` (${od.doc_date})` : ''), od.giobby_url)).join(' · ')
        : '';
    }
    if (ocTbody) {
      if (!activeOcRows.length) {
        ocTbody.innerHTML = '<tr><td colspan="6" class="muted-small">Nessuna riga OC attiva.</td></tr>';
      } else {
        ocTbody.innerHTML = activeOcRows.map(r => {
          const ocBadge = r.oc_number
            ? fmtDocLink(`OC ${r.oc_number}`, r.oc_giobby_url)
            : escapeHtml(r.commessa_code || '-');
          const up = r.unit_price !== '' && r.unit_price != null ? fmtUnit(r.unit_price) : '-';
          const tot = r.total !== '' && r.total != null ? `${Number(r.total).toFixed(2)} €` : '-';
          return `
            <tr>
              <td style="white-space:nowrap">${ocBadge}</td>
              <td>${r.code ? `<code style="font-size:10px">${escapeHtml(r.code)}</code> ` : ''}${escapeHtml(r.description)}</td>
              <td style="white-space:nowrap">${escapeHtml(String(r.qty ?? '-'))}${r.uom ? ` ${escapeHtml(r.uom)}` : ''}</td>
              <td>${up}</td>
              <td><strong>${tot}</strong></td>
              <td style="white-space:nowrap">
                <button type="button" class="btn-ghost gc-btn-exclude-oc" data-row-key="${escapeHtml(r.row_key)}" title="Elimina riga di servizio non inerente a costi" style="font-size:11px;padding:2px 6px">🗑️ Elimina</button>
              </td>
            </tr>
          `;
        }).join('');
        ocTbody.querySelectorAll('.gc-btn-exclude-oc').forEach(btn => {
          btn.addEventListener('click', async () => {
            await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(commessaKey)}/conteggio-x/toggle-oc-row`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ row_key: btn.dataset.rowKey, excluded: true })
            });
            gcForceExcelRefresh = true;
            await loadGcConteggioPreview(commessaKey);
          });
        });
      }
    }
    if (ocExcludedWrap) {
      if (excludedOcRows.length > 0) {
        ocExcludedWrap.innerHTML = `
          <details>
            <summary style="cursor:pointer">🗑️ ${excludedOcRows.length} rig${excludedOcRows.length === 1 ? 'a' : 'he'} di servizio eliminat${excludedOcRows.length === 1 ? 'a' : 'e'} (clicca per ripristinare)</summary>
            <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:6px">
              ${excludedOcRows.map(r => `<button type="button" class="btn-ghost gc-btn-restore-oc" data-row-key="${escapeHtml(r.row_key)}" style="font-size:11px;padding:2px 6px;border:1px solid var(--border)">↩ ${escapeHtml(r.description)}</button>`).join('')}
            </div>
          </details>
        `;
        ocExcludedWrap.querySelectorAll('.gc-btn-restore-oc').forEach(btn => {
          btn.addEventListener('click', async () => {
            await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(commessaKey)}/conteggio-x/toggle-oc-row`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ row_key: btn.dataset.rowKey, excluded: false })
            });
            gcForceExcelRefresh = true;
            await loadGcConteggioPreview(commessaKey);
          });
        });
      } else {
        ocExcludedWrap.innerHTML = '';
      }
    }

    const items = d.items || [];
    const totRicavi = items.reduce((acc, it) => {
      const q = Number(it.qty || 0);
      const p = Number(it.unit_price || 0);
      return acc + (Number.isFinite(q * p) ? q * p : 0);
    }, 0);

    const conflicts = d.cost_conflicts || [];
    if (conflictsBox && conflicts.length > 0) {
      conflictsBox.classList.remove('hidden');
      conflictsBox.innerHTML = `
        <div style="font-weight:600;margin-bottom:6px">⚠️ Possibile sovrapposizione tra DDT e Fattura/OF — Conferma quale usare:</div>
        ${conflicts.map(cf => `
          <div style="margin-bottom:6px;padding-bottom:6px;border-bottom:1px dashed rgba(245,158,11,0.35)">
            <div><strong>Categoria: ${escapeHtml(cf.family.toUpperCase())}</strong> (attualmente attivo: <code>${cf.choice === 'alt' ? 'Fattura / OF' : (cf.choice === 'both' ? 'Entrambi' : 'DDT')}</code>)</div>
            <div class="muted-small">• <strong>DDT</strong>: ${cf.ddt_items.map(x => `${escapeHtml(x.description)} (${x.qty}) [${escapeHtml(x.doc_label)}]`).join('; ')}</div>
            <div class="muted-small">• <strong>Fattura / OF</strong>: ${cf.alt_items.map(x => `${escapeHtml(x.description)} (${x.qty}) [${escapeHtml(x.doc_label)}]`).join('; ')}</div>
            <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap">
              <button type="button" class="${cf.choice === 'ddt' ? 'btn-primary' : 'btn-ghost'} gc-btn-conflict" data-fam="${escapeHtml(cf.family)}" data-choice="ddt" style="font-size:11px;padding:2px 8px">Usa DDT</button>
              <button type="button" class="${cf.choice === 'alt' ? 'btn-primary' : 'btn-ghost'} gc-btn-conflict" data-fam="${escapeHtml(cf.family)}" data-choice="alt" style="font-size:11px;padding:2px 8px">Usa Fattura / OF</button>
              <button type="button" class="${cf.choice === 'both' ? 'btn-primary' : 'btn-ghost'} gc-btn-conflict" data-fam="${escapeHtml(cf.family)}" data-choice="both" style="font-size:11px;padding:2px 8px">Includi entrambi</button>
            </div>
          </div>
        `).join('')}
      `;
      conflictsBox.querySelectorAll('.gc-btn-conflict').forEach(btn => {
        btn.addEventListener('click', async () => {
          await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(commessaKey)}/conteggio-x/set-conflict-choice`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ family: btn.dataset.fam, choice: btn.dataset.choice })
          });
          gcForceExcelRefresh = true;
          await loadGcConteggioPreview(commessaKey);
        });
      });
    }

    // 2. TABELLA TUTTI I DDT DI USCITA COLLEGATI
    const ddtDocs = Array.isArray(d.ddt_docs) ? d.ddt_docs : [];
    if (ddtLinks) {
      ddtLinks.innerHTML = ddtDocs.length > 0
        ? ddtDocs.map(dd => fmtDocLink(`DDT ${dd.doc_number || ''}`.trim() + (dd.doc_date ? ` (${dd.doc_date})` : ''), dd.giobby_url)).join(' · ')
        : '';
    }
    let totDdtCosti = 0;
    const flatDdtRows = ddtDocs.flatMap(dd => (dd.rows || []).map(r => ({
      ...r,
      _ddt_number: dd.doc_number || '',
      _ddt_date: dd.doc_date || '',
      _ddt_url: dd.giobby_url || ''
    })));
    if (ddtTbody) {
      if (!flatDdtRows.length) {
        ddtTbody.innerHTML = '<tr><td colspan="7" class="muted-small">Nessun DDT di uscita collegato alla commessa.</td></tr>';
      } else {
        ddtTbody.innerHTML = flatDdtRows.map(c => {
          const { hasCost, rowTot, altsHtml } = renderGcCostRowCells(c, fmtUnit);
          if (hasCost && Number.isFinite(rowTot)) totDdtCosti += rowTot;
          const ddtBadge = fmtDocLink(`DDT ${c._ddt_number || '-'}`.trim(), c._ddt_url);
          return `
            <tr>
              <td style="white-space:nowrap">${ddtBadge}${c._ddt_date ? `<div class="muted-small" style="font-size:10px">${escapeHtml(c._ddt_date)}</div>` : ''}</td>
              <td>${c.code ? `<code style="font-size:10px">${escapeHtml(c.code)}</code> ` : ''}${escapeHtml(c.description)}${altsHtml}</td>
              <td style="white-space:nowrap">${escapeHtml(String(c.qty ?? '-'))}${c.uom ? ` ${escapeHtml(c.uom)}` : ''}</td>
              <td>${hasCost ? `<strong>${fmtUnit(c.unit_cost)}</strong>` : '<span class="badge-err">Mancante</span>'}</td>
              <td>${hasCost ? `<strong>${rowTot.toFixed(2)} €</strong>` : '-'}</td>
              <td class="muted-small">${escapeHtml(c.source || '-')}</td>
              <td style="white-space:nowrap">
                <button type="button" class="btn-ghost gc-btn-find-price" data-source="listino" data-desc="${escapeHtml(c.description)}" data-code="${escapeHtml(c.code || '')}" style="font-size:11px;padding:2px 6px" title="Cerca nel Listino Inventario">📦 Listino</button>
                <button type="button" class="btn-ghost gc-btn-find-price" data-source="fatture" data-desc="${escapeHtml(c.description)}" data-code="${escapeHtml(c.code || '')}" style="font-size:11px;padding:2px 6px" title="Cerca nelle Fatture di Acquisto">🔍 Fattura</button>
              </td>
            </tr>
          `;
        }).join('');
        if (ddtTfoot) {
          ddtTfoot.innerHTML = `
            <tr>
              <td colspan="4" style="text-align:right"><strong>Totale DDT Uscita:</strong></td>
              <td><strong>${totDdtCosti.toFixed(2)} €</strong></td>
              <td colspan="2"></td>
            </tr>
          `;
        }
        bindGcCostActionButtons(ddtTbody);
      }
    }

    const costs = d.material_costs || [];
    const nonDdtCosts = costs.filter(c => c.origin_kind !== 'DDT');
    if (otherWrap) {
      otherWrap.classList.toggle('hidden', nonDdtCosts.length === 0);
    }
    let totCosti = 0;
    for (const c of costs) {
      const hasCost = c.unit_cost !== '' && c.unit_cost !== null && c.unit_cost !== undefined;
      const qtyNum = Number(c.qty || 0);
      const rowTot = hasCost ? qtyNum * Number(c.unit_cost) : 0;
      if (hasCost && Number.isFinite(rowTot)) totCosti += rowTot;
    }

    if (tbody && nonDdtCosts.length > 0) {
      let totOther = 0;
      tbody.innerHTML = nonDdtCosts.map(c => {
        const { hasCost, rowTot, altsHtml } = renderGcCostRowCells(c, fmtUnit);
        if (hasCost && Number.isFinite(rowTot)) totOther += rowTot;
        const originBadge = c.origin_kind
          ? `<span class="badge-warn" style="font-size:10px;padding:1px 4px;border-radius:4px;margin-right:4px">${escapeHtml(c.origin_kind)}</span>`
          : '';
        return `
          <tr>
            <td>${originBadge}${escapeHtml(c.description)}${altsHtml}</td>
            <td>${escapeHtml(String(c.qty ?? '-'))}</td>
            <td>${hasCost ? `<strong>${fmtUnit(c.unit_cost)}</strong>` : '<span class="badge-err">Mancante</span>'}</td>
            <td>${hasCost ? `<strong>${rowTot.toFixed(2)} €</strong>` : '-'}</td>
            <td class="muted-small">${escapeHtml(c.source || '-')}</td>
            <td style="white-space:nowrap">
              <button type="button" class="btn-ghost gc-btn-find-price" data-source="listino" data-desc="${escapeHtml(c.description)}" data-code="${escapeHtml(c.code || '')}" style="font-size:11px;padding:2px 6px" title="Cerca nel Listino Inventario">📦 Listino</button>
              <button type="button" class="btn-ghost gc-btn-find-price" data-source="fatture" data-desc="${escapeHtml(c.description)}" data-code="${escapeHtml(c.code || '')}" style="font-size:11px;padding:2px 6px" title="Cerca nelle Fatture di Acquisto">🔍 Fattura</button>
            </td>
          </tr>
        `;
      }).join('');
      if (tfoot) {
        tfoot.innerHTML = `
          <tr>
            <td colspan="3" style="text-align:right"><strong>Totale altri costi:</strong></td>
            <td><strong>${totOther.toFixed(2)} €</strong></td>
            <td colspan="2"></td>
          </tr>
        `;
      }
      bindGcCostActionButtons(tbody);
    }

    if (totBar) {
      const marg = totRicavi - totCosti;
      totBar.innerHTML = totRicavi > 0
        ? `Vendita (OC): <strong>${totRicavi.toFixed(2)} €</strong> · Costi materiali: <strong>${totCosti.toFixed(2)} €</strong> · Differenza (escl. posa): <strong>${marg.toFixed(2)} €</strong>`
        : `Totale costi materiali (escl. posa): <strong>${totCosti.toFixed(2)} €</strong>`;
      const deduped = Array.isArray(d.deduped_items) ? d.deduped_items : [];
      let ddEl = document.getElementById('gc-cx-deduped-box');
      if (!ddEl && totBar.parentNode) {
        ddEl = document.createElement('div');
        ddEl.id = 'gc-cx-deduped-box';
        totBar.insertAdjacentElement('afterend', ddEl);
      }
      if (ddEl) {
        if (deduped.length > 0) {
          ddEl.innerHTML = `
            <details style="margin-top:6px;padding:6px 10px;border:1px solid var(--border);border-radius:6px;font-size:11px">
              <summary style="cursor:pointer"><strong>🛡️ ${deduped.length} voce/i già coperta/e da altro documento (evitato doppio conteggio)</strong></summary>
              <ul style="margin:6px 0 0 16px;padding:0">
                ${deduped.map(x => `<li><strong>${escapeHtml(x.description || '-')}</strong> (${escapeHtml(String(x.qty ?? '-'))}) — <em>${escapeHtml(x.source || '')}</em>: ${escapeHtml(x.reason || '')}</li>`).join('')}
              </ul>
            </details>
          `;
        } else {
          ddEl.innerHTML = '';
        }
      }
    }

    const firstMissing = flatDdtRows.find(c => c.unit_cost === '' || c.unit_cost === null || c.unit_cost === undefined)
      || costs.find(c => c.unit_cost === '' || c.unit_cost === null || c.unit_cost === undefined);
    if (firstMissing && !gcPriceTarget) {
      gcPriceTarget = { kind: 'cost', description: firstMissing.description, code: firstMissing.code || '' };
      if ($('#gc-price-query')) $('#gc-price-query').value = firstMissing.description;
      if ($('#gc-price-target-label')) $('#gc-price-target-label').innerHTML = `Prezzo mancante per: <strong>${escapeHtml(firstMissing.description)}</strong>`;
      runGcPriceSearch();
    }
  } catch (err) {
    if (ddtTbody) ddtTbody.innerHTML = `<tr><td colspan="7" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function runGcPriceSearch() {
  const q = $('#gc-price-query')?.value?.trim() || '';
  const supplier = $('#gc-price-supplier')?.value || '';
  const source = $('#gc-price-source')?.value || 'all';
  const tbody = $('#gc-price-results-tbody');
  const btn = $('#gc-price-search-btn');
  if (!tbody) return;
  if (!q && !gcPriceTarget?.code) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted-small">Inserisci una descrizione o seleziona un materiale sopra.</td></tr>';
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Cerco...'; }
  tbody.innerHTML = '<tr><td colspan="6" class="muted-small">Ricerca su fatture Giobby, listino e indice acquisti...</td></tr>';
  try {
    const params = new URLSearchParams({
      q,
      code: gcPriceTarget?.code || '',
      supplier,
      source
    });
    const d = await api(`/api/commerciale/gestione-commesse/price-search?${params.toString()}`);
    if (!d.ok) {
      tbody.innerHTML = `<tr><td colspan="6" class="error-msg">${escapeHtml(d.error || 'Errore ricerca')}</td></tr>`;
      return;
    }
    const res = d.results || [];
    const suggested = Array.isArray(d.suggested_categories) ? d.suggested_categories : [];
    const lblEl = $('#gc-price-target-label');
    if (lblEl) {
      const baseLbl = gcPriceTarget
        ? `Target: <strong>${escapeHtml(gcPriceTarget.description)}</strong>`
        : '';
      const chipsHtml = suggested.length > 0
        ? `<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;align-items:center">
            <span class="muted-small" style="font-size:11px">💡 Categoria suggerita:</span>
            ${suggested.map(s => `<button type="button" class="btn-ghost gc-btn-suggest-term" data-term="${escapeHtml(s.terms?.[0] || s.category)}" title="${escapeHtml(s.reason || '')}" style="font-size:11px;padding:1px 7px;border:1px solid var(--border)"><strong>${escapeHtml(s.category)}</strong></button>`).join('')}
          </div>`
        : '';
      lblEl.innerHTML = `${baseLbl}${chipsHtml}`;
      lblEl.querySelectorAll('.gc-btn-suggest-term').forEach(btn => {
        btn.addEventListener('click', () => {
          if ($('#gc-price-query')) $('#gc-price-query').value = btn.dataset.term || '';
          if ($('#gc-price-source')) $('#gc-price-source').value = 'listino';
          runGcPriceSearch();
        });
      });
    }
    if (!res.length) {
      const msg = supplier
        ? `Nessun risultato trovato per il fornitore "${escapeHtml(supplier)}". Prova a selezionare "Tutti i fornitori".`
        : 'Nessun risultato trovato. Prova a rimuovere qualche parola o cambiare fornitore.';
      tbody.innerHTML = `<tr><td colspan="6" class="muted-small">${msg}</td></tr>`;
      return;
    }
    tbody.innerHTML = res.map(r => {
      const pNum = Number(r.price || 0);
      const pTxt = pNum > 0
        ? (pNum < 1 ? `${pNum.toFixed(4)} €` : `${pNum.toFixed(2)} €`)
        : (r.giobby_url ? 'Apri fatt. ↗' : '0.00 €');
      const srcLabel = `${escapeHtml(r.source || '')} ${r.doc_number ? `#${escapeHtml(r.doc_number)}` : ''}`;
      const srcHtml = r.giobby_url
        ? `<a href="${escapeHtml(r.giobby_url)}" target="_blank" rel="noopener">${srcLabel} ↗</a>`
        : srcLabel;
      return `
      <tr>
        <td>${escapeHtml(r.supplier || '-')}</td>
        <td>${srcHtml}</td>
        <td>${escapeHtml(r.doc_date || '-')}</td>
        <td>${escapeHtml(r.description || '-')}</td>
        <td><strong>${pTxt}</strong></td>
        <td style="white-space:nowrap">
          ${gcPriceTarget ? `<button type="button" class="btn-primary gc-btn-apply-price" data-price="${pNum}" style="font-size:11px;padding:2px 6px">Usa</button>` : ''}
          ${gcPriceTarget && pNum > 0 ? `<button type="button" class="btn-ghost gc-btn-extract-g26" data-code="${escapeHtml(r.code || '')}" data-desc="${escapeHtml(r.description || '')}" data-price="${pNum}" data-source="${escapeHtml(r.source || '')}" style="font-size:11px;padding:2px 6px;margin-left:3px" title="Salva in Magazzino & Listini (pronto per G26 / Giobby) e applica alla commessa">＋ Estrai in G26</button>` : ''}
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('.gc-btn-apply-price').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!gcPopupCommessa || !gcPriceTarget) return;
        const priceVal = Number(btn.dataset.price || 0);
        const saveRes = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(gcPopupCommessa.commessa_key)}/conteggio-x/set-price`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: gcPriceTarget.kind || 'cost',
            description: gcPriceTarget.description,
            price: priceVal
          })
        });
        if (saveRes.ok) {
          gcForceExcelRefresh = true;
          await loadGcConteggioPreview(gcPopupCommessa.commessa_key);
        }
      });
    });

    tbody.querySelectorAll('.gc-btn-extract-g26').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!gcPopupCommessa || !gcPriceTarget) return;
        const priceVal = Number(btn.dataset.price || 0);
        const codeVal = btn.dataset.code || '';
        const descVal = btn.dataset.desc || gcPriceTarget.description || '';
        const srcVal = btn.dataset.source || '';
        btn.disabled = true;
        btn.textContent = '⏳...';
        try {
          const mlRes = await api('/api/hub/magazzino-listini/concilia', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              codice: codeVal,
              descrizione: descVal,
              purchase_price: priceVal,
              note: `Estratto da Conteggio X (${gcPopupCommessa.commessa_key}) verso G26 — origine: ${srcVal}`,
              sync_giobby: false
            })
          });
          if (!mlRes.ok) {
            alert(mlRes.error || 'Errore salvataggio in Magazzino & Listini.');
            return;
          }
          const saveRes = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(gcPopupCommessa.commessa_key)}/conteggio-x/set-price`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: gcPriceTarget.kind || 'cost',
              description: gcPriceTarget.description,
              price: priceVal
            })
          });
          if (saveRes.ok) {
            gcForceExcelRefresh = true;
            await loadGcConteggioPreview(gcPopupCommessa.commessa_key);
          }
        } finally {
          btn.disabled = false;
          btn.textContent = '＋ Estrai in G26';
        }
      });
    });
    $('#gc-cx-search-box')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔍 Cerca'; }
  }
}

$('#gc-price-search-btn')?.addEventListener('click', runGcPriceSearch);
$('#gc-price-query')?.addEventListener('keydown', e => { if (e.key === 'Enter') runGcPriceSearch(); });
$('#gc-price-supplier')?.addEventListener('change', runGcPriceSearch);
$('#gc-price-source')?.addEventListener('change', runGcPriceSearch);

function openGcPopup({ type = 'info', title = '', message = '', commessa_key = '', cliente = '', conteggio_x = null } = {}) {
  const modal = $('#gc-popup-modal');
  if (!modal) return;
  gcPopupCommessa = commessa_key ? { commessa_key, cliente } : null;
  gcPriceTarget = null;
  gcForceExcelRefresh = false;
  $('#gc-popup-title').textContent = title || 'Notifica Gestione Commesse';
  $('#gc-popup-msg').textContent = message || '';
  const isConteggio = type === 'conteggio_x';
  $('#gc-popup-conteggio-box')?.classList.toggle('hidden', !isConteggio);
  $('#gc-popup-send-amm')?.classList.toggle('hidden', !isConteggio);
  $('#gc-popup-quick-nav')?.classList.toggle('hidden', !commessa_key);
  if ($('#gc-popup-note')) $('#gc-popup-note').value = conteggio_x?.note || '';
  if ($('#gc-price-results-tbody')) $('#gc-price-results-tbody').innerHTML = '';
  if ($('#gc-price-target-label')) $('#gc-price-target-label').textContent = '';

  if (isConteggio) {
    const alreadyOpened = Boolean(conteggio_x?.opened_at || conteggio_x?.file_name);
    const alreadySaved = Boolean(conteggio_x?.saved_confirmed);
    if ($('#gc-popup-confirm-save')) $('#gc-popup-confirm-save').disabled = !alreadyOpened;
    if ($('#gc-popup-send-amm')) $('#gc-popup-send-amm').disabled = !alreadySaved;
    if ($('#gc-popup-file-status')) {
      $('#gc-popup-file-status').innerHTML = alreadySaved
        ? `✅ File <code>${escapeHtml(conteggio_x.file_name || 'Conteggio_X.ods')}</code> salvato. Ora puoi inviarlo ad Amministrazione.`
        : (alreadyOpened
          ? `📂 File <code>${escapeHtml(conteggio_x.file_name || 'Conteggio_X.ods')}</code> aperto: salvalo in Excel e clicca "Conferma salvataggio".`
          : '1) Apri il file precompilato in Excel, 2) salvalo, 3) poi invia ad Amministrazione.');
    }
    if (commessa_key) loadGcConteggioPreview(commessa_key);
  }
  modal.classList.remove('hidden');
}

$('#gc-popup-close')?.addEventListener('click', () => {
  $('#gc-popup-modal')?.classList.add('hidden');
});

$('#gc-popup-modal')?.addEventListener('click', (e) => {
  if (e.target && e.target.id === 'gc-popup-modal') {
    $('#gc-popup-modal')?.classList.add('hidden');
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#gc-popup-modal')?.classList.contains('hidden')) {
    $('#gc-popup-modal')?.classList.add('hidden');
  }
});

document.querySelectorAll('.gc-quick-jump').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.target;
    const code = gcPopupCommessa?.commessa_key || '';
    if (!target) return;
    switchView(target);
    if (target === 'ciclo-commessa' && code && $('#ciclo-search')) {
      $('#ciclo-search').value = code;
      loadCicloCommessa(code);
    }
  });
});

$('#gc-popup-open-excel')?.addEventListener('click', async () => {
  if (!gcPopupCommessa) return;
  const statusEl = $('#gc-popup-file-status');
  if (statusEl) statusEl.textContent = 'Generazione e apertura in Excel...';
  try {
    const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(gcPopupCommessa.commessa_key)}/conteggio-x/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceRefresh: true })
    });
    gcForceExcelRefresh = false;
    if (!res.ok) {
      if (statusEl) statusEl.innerHTML = `<span class="badge-err">${escapeHtml(res.error || 'Errore apertura Excel')}</span>`;
      return;
    }
    if ($('#gc-popup-confirm-save')) $('#gc-popup-confirm-save').disabled = false;
    if ($('#gc-popup-send-amm')) $('#gc-popup-send-amm').disabled = true;
    if (!res.launched_in_excel && res.download_url) {
      await downloadCsvWithAuth(res.download_url, res.file_name || 'Conteggio_X.ods');
    }
    if (statusEl) {
      statusEl.innerHTML = `📊 File <code>${escapeHtml(res.file_name)}</code> ${res.launched_in_excel ? 'aperto in Excel' : 'scaricato nel browser (aprilo con Excel/Calc)'}. <a href="#" id="gc-popup-download-link" style="color:#38bdf8;text-decoration:underline">Scarica di nuovo</a><br/>Salva le modifiche in Excel e poi clicca <strong>2. Conferma salvataggio</strong>.`;
      $('#gc-popup-download-link')?.addEventListener('click', (ev) => {
        ev.preventDefault();
        if (res.download_url) downloadCsvWithAuth(res.download_url, res.file_name || 'Conteggio_X.ods').catch(err => alert(err.message));
      });
    }
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<span class="badge-err">${escapeHtml(err.message)}</span>`;
  }
});

$('#gc-popup-confirm-save')?.addEventListener('click', async () => {
  if (!gcPopupCommessa) return;
  const statusEl = $('#gc-popup-file-status');
  try {
    const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(gcPopupCommessa.commessa_key)}/conteggio-x/confirm-save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manualConfirm: true })
    });
    if (!res.ok || !res.saved) {
      if (statusEl) statusEl.innerHTML = `<span class="badge-err">${escapeHtml(res.error || 'Salvataggio non confermato')}</span>`;
      return;
    }
    if ($('#gc-popup-send-amm')) $('#gc-popup-send-amm').disabled = false;
    if (statusEl) {
      statusEl.innerHTML = `✅ Salvataggio confermato per <code>${escapeHtml(res.file_name)}</code>${res.modified_on_disk ? ' (modifica rilevata su disco)' : ''}. Ora puoi inviare ad Amministrazione.`;
    }
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<span class="badge-err">${escapeHtml(err.message)}</span>`;
  }
});

$('#gc-popup-send-amm')?.addEventListener('click', async () => {
  if (!gcPopupCommessa) return;
  const note = $('#gc-popup-note')?.value?.trim() || '';
  const res = await saveGestioneCommessa(gcPopupCommessa.commessa_key, {
    cliente: gcPopupCommessa.cliente,
    conteggio_x: {
      stato: 'si',
      compilato_at: new Date().toISOString(),
      inviato_amm: true,
      note
    }
  });
  if (res?.ok) {
    $('#gc-popup-modal')?.classList.add('hidden');
    loadGestioneCommesse();
  }
});

async function saveGestioneCommessa(commessaKey, payload) {
  try {
    const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(commessaKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      alert(res.error || 'Errore salvataggio commessa');
      return null;
    }
    if (Array.isArray(res.popups) && res.popups.length > 0) {
      openGcPopup(res.popups[0]);
    }
    return res;
  } catch (err) {
    alert(err.message);
    return null;
  }
}

function renderGcFatturazioneCell(row) {
  const fat = row.fatturazione || {};
  const items = Array.isArray(fat.items) ? fat.items : [];
  const total = Number(fat.totale_da_emettere || 0);
  const cleanRawPag = fat.raw_pagamenti
    ? String(fat.raw_pagamenti).replace(/<br\s*\/?>/gi, ' · ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const rawPag = cleanRawPag ? ` title="Pagamenti Genesy: ${escapeHtml(cleanRawPag)}"` : '';

  if (total === 0 && items.length === 0) {
    return `
      <div${rawPag}>
        <div class="muted-small" style="font-size:12px">Modalità non specificata su Genesy</div>
      </div>
    `;
  }

  const pills = items.map((it, idx) => {
    const cls = it.saldata ? 'badge-ok' : (it.emessa ? 'badge-warn' : '');
    const icon = it.saldata ? '✅' : (it.emessa ? '📄' : '⬜');
    const stText = it.saldata ? 'Saldata' : (it.emessa ? 'Emessa' : 'Da emettere');
    return `
      <div style="display:flex;align-items:center;gap:4px;margin-bottom:2px;font-size:12px">
        <span class="${cls}" style="padding:1px 5px;border-radius:4px" title="${escapeHtml(it.doc_number || stText)}">${icon} ${it.numero}/${total} ${stText}</span>
        <label style="font-size:11px;cursor:pointer"><input type="checkbox" class="gc-fat-emessa" data-code="${escapeHtml(row.commessa_key)}" data-idx="${idx}" ${it.emessa ? 'checked' : ''}/> Em.</label>
        <label style="font-size:11px;cursor:pointer"><input type="checkbox" class="gc-fat-saldata" data-code="${escapeHtml(row.commessa_key)}" data-idx="${idx}" ${it.saldata ? 'checked' : ''}/> Pag.</label>
      </div>
    `;
  }).join('');

  return `
    <div${rawPag}>
      <div style="font-weight:600;margin-bottom:4px;font-size:12px">
        Previste: ${total} fatt. (${fat.emesse_count || 0} emesse, ${fat.saldate_count || 0} pagate)
      </div>
      ${pills}
      ${cleanRawPag ? `<details class="gc-merce-documenti" style="max-width:220px;margin-top:2px"><summary>Pagamenti</summary><div class="muted-small" style="white-space:normal;margin-top:2px">${escapeHtml(cleanRawPag)}</div></details>` : ''}
    </div>
  `;
}

function renderGestioneCommesseTable(rows, tbodySelector = '#gc-tbody', isHistoryList = false) {
  const tbody = $(tbodySelector);
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = isHistoryList
      ? '<tr><td colspan="9" class="muted-small">Nessuna commessa da verificare nello storico di Nuovo Cruscotto.</td></tr>'
      : '<tr><td colspan="9" class="muted-small">Nessuna commessa trovata con i filtri attuali.</td></tr>';
    return;
  }

  const merceOpts = [
    ['ripristino', 'Ripristino'],
    ['in_attesa', 'In attesa (OC)'],
    ['ordinata', 'Ordinata (OdA/OF)'],
    ['in_lavorazione', 'In lavorazione'],
    ['entrata_parziale', 'Entrata parziale (EM)'],
    ['entrata_da_verificare', 'In magazzino · da verificare (EM)'],
    ['a_magazzino', 'In magazzino'],
    ['a_magazzino_nc', 'In magazzino (da NC · no EM)'],
    ['consegna_parziale', 'Consegna parziale (DDT)'],
    ['consegna_da_verificare', 'Consegnata · da verificare (DDT)'],
    ['consegnata', 'Consegnata (DDT)'],
    ['da_verificare', 'Associazione da verificare'],
    ['documenti_non_associati', 'Nessun documento associato']
  ];

  tbody.innerHTML = rows.map(r => {
    const avanzOpts = [
      ['in_attesa', 'In attesa'],
      ['calendarizzato', 'Calendarizzato'],
      ['in_esecuzione', 'In esecuzione'],
      ['bloccato', 'Bloccato'],
      ...(r.is_ripristino ? [] : [['fine_esecuzione_pavimento', 'Fine esecuzione pavimento']]),
      ['lavori_finiti', 'Lavori finiti']
    ];
    const autoMerceLabel = merceOpts.find(([value]) => value === r.merce_auto)?.[1] || '';
    const merceDocLabels = { OC: 'OC', OF: 'OF/OdA', EM: 'EM', DDT: 'DDT uscita' };
    const merceDocStyles = {
      OC: 'background:#f1f5f9;color:#334155',
      OF: 'background:#fef3c7;color:#92400e',
      EM: 'background:#dbeafe;color:#1e40af',
      DDT: 'background:#dcfce7;color:#166534'
    };
    const merceDocs = Array.isArray(r.merce_documenti) ? r.merce_documenti : [];
    const merceSuppliers = Array.isArray(r.merce_fornitori) ? r.merce_fornitori : [];
    const mercePending = Number(r.merce_da_verificare) || 0;
    const merceCandidates = Array.isArray(r.merce_candidati) ? r.merce_candidati : [];
    const renderMerceDocChip = doc => {
      const shortLabel = escapeHtml([merceDocLabels[doc.type] || doc.type, doc.number].filter(Boolean).join(' '));
      const tip = escapeHtml([
        [merceDocLabels[doc.type] || doc.type, doc.number, doc.date].filter(Boolean).join(' '),
        doc.supplier ? `Fornitore: ${doc.supplier}` : '',
        doc.reference ? `Rif: ${doc.reference}` : '',
        doc.reason ? `Abbinamento: ${doc.reason}` : ''
      ].filter(Boolean).join(' | '));
      const style = `display:inline-block;padding:1px 6px;border-radius:10px;font-size:11px;text-decoration:none;margin:1px 2px 1px 0;${merceDocStyles[doc.type] || 'background:#f1f5f9;color:#334155'}`;
      return doc.url
        ? `<a href="${escapeHtml(doc.url)}" target="_blank" rel="noopener noreferrer" title="${tip}" style="${style}">${shortLabel} ↗</a>`
        : `<span title="${tip}" style="${style}">${shortLabel}</span>`;
    };
    const renderMerceDoc = doc => {
      const parts = [merceDocLabels[doc.type] || doc.type, doc.number, doc.date].filter(Boolean).join(' ');
      const label = escapeHtml(parts);
      const supplierText = doc.supplier && (doc.type === 'OF' || doc.type === 'EM') ? ` <span class="muted-small">· ${escapeHtml(doc.supplier)}</span>` : '';
      const link = doc.url ? `<a href="${escapeHtml(doc.url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
      return `<li title="${escapeHtml(doc.reference || '')}">${link}${supplierText} <span class="muted-small">· ${escapeHtml(doc.reason)}</span></li>`;
    };
    const supplierStatusLabels = {
      complete: 'EM completa',
      partial: 'EM parziale',
      ordered: 'In attesa EM',
      unknown: 'EM da verificare'
    };
    const renderSuppliers = () => {
      if (merceSuppliers.length < 2) return '';
      const items = merceSuppliers.map(s => {
        const ofList = (s.of_numbers || []).length ? `OF ${s.of_numbers.join(', ')}` : `${s.of_count} OF`;
        const emList = (s.em_numbers || []).length ? ` → EM ${s.em_numbers.join(', ')}` : '';
        return `<li><strong>${escapeHtml(s.supplier)}</strong>: ${escapeHtml(ofList + emList)} <span class="muted-small">(${escapeHtml(supplierStatusLabels[s.status] || s.status)})</span></li>`;
      }).join('');
      return `<details class="gc-merce-documenti"><summary>Fornitori OC (${merceSuppliers.length})</summary><ul>${items}</ul></details>`;
    };
    const salCount = Number(r.fatturazione?.saldate_count || 0);
    const totFat = Number(r.fatturazione?.totale_da_emettere || 4);
    const reqPaid = Math.min(2, totFat);
    const consBadge = r.consegnabilita === 'si'
      ? '<span class="badge-ok">SÌ</span>'
      : `<span class="badge-err">NO (${salCount < reqPaid ? `attesa ${reqPaid}ª fatt. pagata` : 'fatture non saldate'})</span>`;

    return `
      <tr data-code="${escapeHtml(r.commessa_key)}">
        <td>
          <strong>${escapeHtml(r.riferimento)}</strong><br/>
          <span>${escapeHtml(r.cliente)}</span><br/>
          <span class="muted-small">${escapeHtml(r.agente)}${r.is_ripristino ? ' · 🔧 Ripristino' : ''}</span>
        </td>
        <td>
          <select class="gc-select-merce" style="max-width: 245px" data-code="${escapeHtml(r.commessa_key)}">
            <option value="" ${!r.merce_manual ? 'selected' : ''}>Automatico · ${escapeHtml(autoMerceLabel)}</option>
            ${merceOpts.map(([v, l]) => `<option value="${v}" ${r.merce_manual && r.merce === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          ${r.merce_auto_advanced ? '<div class="muted-small" style="font-size:10px;color:#166534;margin-top:2px">↻ Avanzato automaticamente da nuovo documento Giobby</div>' : ''}
          ${r.merce_from_warehouse ? '<div style="margin-top:3px"><span style="display:inline-block;padding:1px 6px;border-radius:10px;font-size:10px;background:#e0f2fe;color:#075985">🏭 Da magazzino (NC · no EM)</span></div>' : ''}
          ${r.merce === 'in_lavorazione' && Array.isArray(r.merce_lavorazioni) && r.merce_lavorazioni.length
            ? `<div style="margin-top:3px;display:flex;flex-direction:column;gap:2px">${r.merce_lavorazioni.map(l => {
                const rawName = String(l.descrizione || '').replace(/_/g, ' ').trim();
                const label = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : 'Lavorazione';
                const extra = [
                  l.origine ? l.origine.toLowerCase() : '',
                  l.fornitore && l.fornitore !== '-' ? l.fornitore : '',
                  l.stato ? l.stato.replace(/_/g, ' ').toLowerCase() : '',
                  l.manca_campione ? 'manca campione' : ''
                ].filter(Boolean).join(' · ');
                return `<span style="display:inline-block;padding:1px 6px;border-radius:8px;font-size:10px;background:#fef3c7;color:#92400e;line-height:1.35" title="${escapeHtml(l.nota || extra)}">🛠️ <strong>${escapeHtml(label)}</strong>${extra ? ` <span style="opacity:.85">(${escapeHtml(extra)})</span>` : ''}</span>`;
              }).join('')}</div>`
            : ''}
          ${merceDocs.length ? `<div style="margin-top:4px;line-height:1.5">${merceDocs.map(renderMerceDocChip).join('')}</div>` : (r.is_ripristino ? '<div style="margin-top:4px"><span class="badge" style="background:#f3e8ff;color:#6b21a8;font-size:11px">🔧 Ripristino</span></div>' : '')}
          ${renderSuppliers()}
          ${merceDocs.length ? `<details class="gc-merce-documenti"><summary>Dettaglio documenti (${merceDocs.length})</summary><ul>${merceDocs.map(renderMerceDoc).join('')}</ul></details>` : ''}
          ${merceCandidates.length
            ? `<details class="gc-merce-documenti"><summary>Da verificare (${mercePending})</summary><ul>${merceCandidates.map(renderMerceDoc).join('')}</ul></details>`
            : mercePending ? `<div class="muted-small">Da verificare (${mercePending})</div>` : ''}
          <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px">
            <button type="button" class="btn-ghost gc-btn-merce-assoc" data-code="${escapeHtml(r.commessa_key)}" style="font-size:11px;padding:1px 6px${mercePending > 0 ? ';border-color:#f59e0b;background:rgba(245,158,11,0.14);color:#fbbf24;font-weight:600' : ''}" title="Associa o scarta documenti Giobby">${mercePending > 0 ? `🔗 Associa (${mercePending} proposti)` : '🔗 Associa'}</button>
            <button type="button" class="btn-ghost gc-btn-archive-storico" data-code="${escapeHtml(r.commessa_key)}" style="font-size:11px;padding:1px 6px" title="Sposta questa commessa in Storico AI">📦 Storico AI</button>
            ${isHistoryList
              ? `<button type="button" class="btn-ghost gc-btn-keep-active" data-code="${escapeHtml(r.commessa_key)}" data-keep="1" style="font-size:11px;padding:1px 6px;color:#166534" title="Sposta nell'elenco delle Commesse Aperte">⬆️ Lascia attiva</button>`
              : (r.in_nc_history && r.keep_active
                ? `<button type="button" class="btn-ghost gc-btn-keep-active" data-code="${escapeHtml(r.commessa_key)}" data-keep="0" style="font-size:11px;padding:1px 6px" title="Rimetti nell'elenco Da verificare">↩️ Da verificare</button>`
                : '')}
          </div>
        </td>
        <td>
          <select class="gc-select-contratto" data-code="${escapeHtml(r.commessa_key)}">
            <option value="" ${!r.contratto ? 'selected' : ''}>-</option>
            <option value="emesso" ${r.contratto === 'emesso' ? 'selected' : ''}>Emesso</option>
            <option value="firmato" ${r.contratto === 'firmato' ? 'selected' : ''}>Firmato</option>
          </select>
        </td>
        <td>${renderGcFatturazioneCell(r)}</td>
        <td>
          <div>${consBadge}</div>
          <select class="gc-select-cons" data-code="${escapeHtml(r.commessa_key)}" style="margin-top:4px">
            <option value="" >Auto (${r.consegnabilita_auto.toUpperCase()})</option>
            <option value="si" ${r.consegnabilita === 'si' ? 'selected' : ''}>Sì</option>
            <option value="no" ${r.consegnabilita === 'no' ? 'selected' : ''}>No</option>
          </select>
        </td>
        <td>
          <select class="gc-select-plaud" data-code="${escapeHtml(r.commessa_key)}">
            <option value="" ${!r.sopralluogo_pietro?.status ? 'selected' : ''}>Da fare</option>
            <option value="eseguito" ${r.sopralluogo_pietro?.status === 'eseguito' ? 'selected' : ''}>Plaud eseguito</option>
          </select>
          <div style="display:flex;gap:4px;align-items:center;margin-top:4px">
            <input type="text" class="gc-input-plaud-note" data-code="${escapeHtml(r.commessa_key)}" value="${escapeHtml(r.sopralluogo_pietro?.note || '')}" placeholder="Nota / link..." style="width:110px" />
            <label class="btn-ghost" style="font-size:11px;padding:2px 6px;cursor:pointer" title="Carica PDF Plaud">
              📎 PDF
              <input type="file" accept="application/pdf" class="gc-input-plaud-pdf hidden" data-code="${escapeHtml(r.commessa_key)}" />
            </label>
          </div>
          ${r.sopralluogo_pietro?.pdf_url ? `<div style="margin-top:4px;font-size:11px"><a href="${escapeHtml(r.sopralluogo_pietro.pdf_url)}" target="_blank">📄 ${escapeHtml(r.sopralluogo_pietro.pdf_file || 'Apri PDF')}</a></div>` : ''}
        </td>
        <td>
          <select class="gc-select-avanzamento" data-code="${escapeHtml(r.commessa_key)}">
            ${avanzOpts.map(([v, l]) => `<option value="${v}" ${r.avanzamento === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          ${r.awaiting_final_verification ? '<div class="badge-warn" style="margin-top:4px;font-size:11px">🔍 In attesa verifica finale (DDT completo)</div>' : ''}
          ${r.data_posa ? `<div class="muted-small" style="margin-top:4px">Posa: ${escapeHtml(r.data_posa)}</div>` : ''}
        </td>
        <td>
          <select class="gc-select-fine-cant" data-code="${escapeHtml(r.commessa_key)}">
            <option value="" ${!r.sopralluogo_fine_cantiere?.status ? 'selected' : ''}>Da fare</option>
            <option value="eseguito" ${r.sopralluogo_fine_cantiere?.status === 'eseguito' ? 'selected' : ''}>Eseguito</option>
          </select>
        </td>
        <td>
          <select class="gc-select-conteggio" data-code="${escapeHtml(r.commessa_key)}">
            <option value="no" ${r.conteggio_x?.stato !== 'si' ? 'selected' : ''}>No</option>
            <option value="si" ${r.conteggio_x?.stato === 'si' ? 'selected' : ''}>Sì</option>
          </select>
          <button type="button" class="btn-ghost gc-btn-conteggio-modal" data-code="${escapeHtml(r.commessa_key)}" style="margin-top:4px;font-size:11px;padding:2px 6px">📊 Excel</button>
          ${r.conteggio_x?.inviato_amm ? '<div class="badge-ok" style="margin-top:4px;font-size:11px">Inviato Amm.</div>' : ''}
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.gc-select-merce').forEach(el => {
    el.addEventListener('change', async () => {
      const row = gcRowsCache.find(x => x.commessa_key === el.dataset.code);
      await saveGestioneCommessa(el.dataset.code, {
        merce_override: el.value,
        agente: row?.agente || '',
        cliente: row?.cliente || '',
        consegnabilita_effettiva: row?.consegnabilita || 'si'
      });
      loadGestioneCommesse();
    });
  });

  tbody.querySelectorAll('.gc-btn-merce-assoc').forEach(btn => {
    btn.addEventListener('click', () => openGcMerceAssocModal(btn.dataset.code));
  });

  tbody.querySelectorAll('.gc-btn-archive-storico').forEach(btn => {
    btn.addEventListener('click', () => archiveGcCommessaPrompt(btn.dataset.code));
  });

  tbody.querySelectorAll('.gc-btn-keep-active').forEach(btn => {
    btn.addEventListener('click', async () => {
      const row = gcRowsCache.find(x => x.commessa_key === btn.dataset.code);
      await saveGestioneCommessa(btn.dataset.code, {
        keep_active_from_history: btn.dataset.keep === '1',
        agente: row?.agente || '',
        cliente: row?.cliente || ''
      });
      loadGestioneCommesse();
    });
  });

  tbody.querySelectorAll('.gc-select-contratto').forEach(el => {
    el.addEventListener('change', async () => {
      await saveGestioneCommessa(el.dataset.code, { contratto: el.value });
    });
  });

  tbody.querySelectorAll('.gc-select-cons').forEach(el => {
    el.addEventListener('change', async () => {
      const row = gcRowsCache.find(x => x.commessa_key === el.dataset.code);
      await saveGestioneCommessa(el.dataset.code, {
        consegnabilita_override: el.value,
        consegnabilita_effettiva: el.value || row?.consegnabilita_auto || 'si',
        agente: row?.agente || '',
        cliente: row?.cliente || ''
      });
      loadGestioneCommesse();
    });
  });

  tbody.querySelectorAll('.gc-select-plaud').forEach(el => {
    el.addEventListener('change', async () => {
      await saveGestioneCommessa(el.dataset.code, {
        sopralluogo_pietro_plaud: { status: el.value }
      });
    });
  });

  tbody.querySelectorAll('.gc-input-plaud-note').forEach(el => {
    el.addEventListener('change', async () => {
      await saveGestioneCommessa(el.dataset.code, {
        sopralluogo_pietro_plaud: { note: el.value.trim() }
      });
    });
  });

  tbody.querySelectorAll('.gc-input-plaud-pdf').forEach(inp => {
    inp.addEventListener('change', async () => {
      const file = inp.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(inp.dataset.code)}/plaud-pdf`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file.name, base64: reader.result })
        });
        if (!res.ok) alert(res.error || 'Errore caricamento PDF Plaud');
        else loadGestioneCommesse();
      };
      reader.readAsDataURL(file);
    });
  });

  tbody.querySelectorAll('.gc-select-avanzamento').forEach(el => {
    el.addEventListener('change', async () => {
      const row = gcRowsCache.find(x => x.commessa_key === el.dataset.code);
      await saveGestioneCommessa(el.dataset.code, {
        avanzamento_override: el.value,
        is_ripristino: Boolean(row?.is_ripristino),
        agente: row?.agente || '',
        cliente: row?.cliente || ''
      });
      loadGestioneCommesse();
    });
  });

  tbody.querySelectorAll('.gc-select-fine-cant').forEach(el => {
    el.addEventListener('change', async () => {
      await saveGestioneCommessa(el.dataset.code, {
        sopralluogo_fine_cantiere: { status: el.value, data: el.value === 'eseguito' ? new Date().toISOString().slice(0, 10) : '' }
      });
    });
  });

  tbody.querySelectorAll('.gc-select-conteggio').forEach(el => {
    el.addEventListener('change', async () => {
      const row = gcRowsCache.find(x => x.commessa_key === el.dataset.code);
      if (el.value === 'si' && !row?.conteggio_x?.saved_confirmed) {
        openGcPopup({
          type: 'conteggio_x',
          commessa_key: row?.commessa_key || el.dataset.code,
          cliente: row?.cliente || '',
          conteggio_x: row?.conteggio_x || null,
          title: `Conteggi X — ${row?.commessa_key || el.dataset.code}`,
          message: `Prima di inviare ad Amministrazione, apri il modello Conteggi X in Excel, salvalo e poi invia.`
        });
        el.value = 'no';
        return;
      }
      await saveGestioneCommessa(el.dataset.code, {
        cliente: row?.cliente || '',
        conteggio_x: {
          stato: el.value,
          inviato_amm: el.value === 'si'
        }
      });
      loadGestioneCommesse();
    });
  });

  tbody.querySelectorAll('.gc-btn-conteggio-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = gcRowsCache.find(x => x.commessa_key === btn.dataset.code);
      openGcPopup({
        type: 'conteggio_x',
        commessa_key: row?.commessa_key || btn.dataset.code,
        cliente: row?.cliente || '',
        conteggio_x: row?.conteggio_x || null,
        title: `Conteggi X — ${row?.commessa_key || btn.dataset.code}`,
        message: `Apri il file Conteggi X precompilato in Excel per ${row?.cliente || btn.dataset.code}, salvalo e poi invia ad Amministrazione.`
      });
    });
  });

  tbody.querySelectorAll('.gc-fat-emessa, .gc-fat-saldata').forEach(el => {
    el.addEventListener('change', async () => {
      const code = el.dataset.code;
      const idx = Number(el.dataset.idx);
      const row = gcRowsCache.find(x => x.commessa_key === code);
      if (!row) return;
      const updatedItems = (row.fatturazione?.items || []).map((it, i) => {
        if (i !== idx) return { emessa: it.emessa, saldata: it.saldata, doc_number: it.doc_number || '' };
        const isEmessa = el.classList.contains('gc-fat-emessa') ? el.checked : (it.emessa || el.checked);
        const isSaldata = el.classList.contains('gc-fat-saldata') ? el.checked : it.saldata;
        return { emessa: isEmessa, saldata: isSaldata, doc_number: it.doc_number || '' };
      });
      await saveGestioneCommessa(code, {
        fatture_dettaglio: updatedItems,
        consegnabilita_effettiva: updatedItems.some(x => x.emessa && !x.saldata) ? 'no' : 'si',
        agente: row.agente || '',
        cliente: row.cliente || ''
      });
      loadGestioneCommesse();
    });
  });
}

let gcKpiFilter = 'all';
let gcBaseCounts = null;

function applyGcKpiFilter(activeRows, historyReviewRows, hiddenUnlinkedCount) {
  const merceSel = $('#gc-merce');
  const currentMerce = merceSel?.value || 'all';
  const effectiveKpi = currentMerce === 'documenti_non_associati' ? 'unlinked' : gcKpiFilter;

  const isUnlinkedMode = currentMerce === 'documenti_non_associati';
  if (!isUnlinkedMode) {
    gcBaseCounts = {
      active: activeRows.length,
      history_review: historyReviewRows.length,
      a_magazzino: gcRowsCache.filter(r => r.merce === 'a_magazzino').length,
      a_magazzino_nc: gcRowsCache.filter(r => r.merce === 'a_magazzino' && r.merce_from_warehouse).length,
      blocked: gcRowsCache.filter(r => r.consegnabilita === 'no').length,
      unlinked: hiddenUnlinkedCount
    };
  }
  const counts = gcBaseCounts || {
    active: activeRows.length,
    history_review: historyReviewRows.length,
    a_magazzino: gcRowsCache.filter(r => r.merce === 'a_magazzino').length,
    a_magazzino_nc: gcRowsCache.filter(r => r.merce === 'a_magazzino' && r.merce_from_warehouse).length,
    blocked: gcRowsCache.filter(r => r.consegnabilita === 'no').length,
    unlinked: hiddenUnlinkedCount
  };

  const activeCard = $('#gc-table')?.closest('.card');
  const historyCard = $('#gc-history-table')?.closest('.card');

  let viewActive = activeRows;
  let viewHistory = historyReviewRows;
  if (effectiveKpi === 'blocked') {
    viewActive = activeRows.filter(r => r.consegnabilita === 'no');
    viewHistory = historyReviewRows.filter(r => r.consegnabilita === 'no');
  } else if (effectiveKpi === 'a_magazzino') {
    viewActive = activeRows.filter(r => r.merce === 'a_magazzino');
    viewHistory = historyReviewRows.filter(r => r.merce === 'a_magazzino');
  } else if (effectiveKpi === 'a_magazzino_nc') {
    viewActive = activeRows.filter(r => r.merce === 'a_magazzino' && r.merce_from_warehouse);
    viewHistory = historyReviewRows.filter(r => r.merce === 'a_magazzino' && r.merce_from_warehouse);
  }
  if (activeCard) activeCard.classList.toggle('hidden', effectiveKpi === 'history_review');
  if (historyCard) historyCard.classList.toggle('hidden', effectiveKpi === 'active');

  if ($('#gc-active-count')) $('#gc-active-count').textContent = String(viewActive.length);
  if ($('#gc-history-count')) $('#gc-history-count').textContent = String(viewHistory.length);

  const cardHtml = (key, label, value, valClass = '', color = '#22c55e', title = '') => {
    const isAct = effectiveKpi === key;
    const style = isAct
      ? `cursor:pointer;outline:2px solid ${color};box-shadow:0 0 0 3px ${color}33;background:${color}18;transition:all .15s ease`
      : 'cursor:pointer;opacity:0.9;transition:all .15s ease';
    const badge = isAct ? `<span style="margin-left:6px;font-size:10px;color:${color};font-weight:700">● ATTIVO</span>` : '';
    return `<div class="sum-card gc-kpi-btn" data-kpi="${key}" style="${style}" title="${escapeHtml(title || 'Clicca per filtrare')}">
      <div class="sum-label">${escapeHtml(label)}${badge}</div>
      <div class="sum-val ${valClass}">${value}</div>
    </div>`;
  };

  if ($('#gc-summary')) {
    $('#gc-summary').innerHTML = [
      cardHtml('active', 'Commesse Aperte', counts.active, '', '#22c55e', 'Mostra solo le Commesse Aperte'),
      cardHtml('history_review', 'Da verificare (Storico NC)', counts.history_review, 'badge-warn', '#f59e0b', 'Mostra solo le commesse da verificare nello Storico NC'),
      cardHtml('a_magazzino', 'A Magazzino', counts.a_magazzino, '', '#3b82f6', 'Filtra per Merce: In magazzino'),
      cardHtml('a_magazzino_nc', 'Da magazzino (no EM)', counts.a_magazzino_nc, '', '#0284c7', 'Filtra commesse pronte in magazzino su Nuovo Cruscotto (senza EM)'),
      cardHtml('blocked', 'Consegna Bloccata (Fatture)', counts.blocked, 'badge-err', '#ef4444', 'Filtra per consegnabilità bloccata (NO)'),
      (counts.unlinked > 0 || isUnlinkedMode)
        ? cardHtml('unlinked', 'Nascoste (senza doc Giobby)', isUnlinkedMode ? gcRowsCache.length : counts.unlinked, 'muted-small', '#94a3b8', 'Mostra le commesse senza documenti Giobby associati')
        : ''
    ].join('');

    $('#gc-summary').querySelectorAll('.gc-kpi-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const kpi = btn.dataset.kpi;
        if (kpi === 'unlinked') {
          if (merceSel) merceSel.value = merceSel.value === 'documenti_non_associati' ? 'all' : 'documenti_non_associati';
          gcKpiFilter = 'all';
          loadGestioneCommesse();
          return;
        }
        if (isUnlinkedMode) {
          if (merceSel) merceSel.value = 'all';
          gcKpiFilter = kpi;
          loadGestioneCommesse();
          return;
        }
        gcKpiFilter = effectiveKpi === kpi ? 'all' : kpi;
        applyGcKpiFilter(activeRows, historyReviewRows, hiddenUnlinkedCount);
      });
    });
  }

  renderGestioneCommesseTable(viewActive, '#gc-tbody', false);
  renderGestioneCommesseTable(viewHistory, '#gc-history-tbody', true);
}

async function loadGestioneCommesse() {
  const q = $('#gc-search')?.value?.trim() || '';
  const agente = $('#gc-agente')?.value || 'all';
  const merce = $('#gc-merce')?.value || 'all';
  const avanzamento = $('#gc-avanzamento')?.value || 'all';
  const year = $('#gc-year')?.value || '2026';
  const tbody = $('#gc-tbody');
  const historyTbody = $('#gc-history-tbody');
  if (tbody) tbody.innerHTML = '<tr><td colspan="9">Caricamento commesse aperte...</td></tr>';
  if (historyTbody) historyTbody.innerHTML = '<tr><td colspan="9">Caricamento storico da verificare...</td></tr>';

  try {
    const params = new URLSearchParams({ q, agente, merce, avanzamento, year });
    const d = await api(`/api/commerciale/gestione-commesse?${params.toString()}`);
    if (!d.ok) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="error-msg">${escapeHtml(d.error || 'Errore caricamento')}</td></tr>`;
      if (historyTbody) historyTbody.innerHTML = '';
      return;
    }

    gcRowsCache = d.rows || [];
    const activeRows = Array.isArray(d.active_rows) ? d.active_rows : gcRowsCache.filter(r => !r.in_nc_history || r.keep_active);
    const historyReviewRows = Array.isArray(d.history_review_rows) ? d.history_review_rows : gcRowsCache.filter(r => r.in_nc_history && !r.keep_active);
    if ($('#gc-active-count')) $('#gc-active-count').textContent = String(activeRows.length);
    if ($('#gc-history-count')) $('#gc-history-count').textContent = String(historyReviewRows.length);
    const isAdmin = Boolean(d.is_admin ?? (state.user?.role === 'ADMIN'));
    const selAg = $('#gc-agente');
    if (selAg) {
      selAg.classList.toggle('hidden', !isAdmin);
      if (isAdmin && Array.isArray(d.agenti)) {
        const prevVal = selAg.value || 'all';
        selAg.innerHTML = '<option value="all">Tutti gli agenti</option>';
        d.agenti.forEach(a => {
          const opt = document.createElement('option');
          opt.value = a;
          opt.textContent = a;
          selAg.appendChild(opt);
        });
        selAg.value = d.agenti.includes(prevVal) ? prevVal : 'all';
      }
    }

    const hiddenUnlinked = Number(d.hidden_unlinked_count || 0);
    applyGcKpiFilter(activeRows, historyReviewRows, hiddenUnlinked);
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#gc-refresh')?.addEventListener('click', loadGestioneCommesse);
$('#gc-search')?.addEventListener('keydown', e => { if (e.key === 'Enter') loadGestioneCommesse(); });
$('#gc-agente')?.addEventListener('change', loadGestioneCommesse);
$('#gc-merce')?.addEventListener('change', loadGestioneCommesse);
$('#gc-avanzamento')?.addEventListener('change', loadGestioneCommesse);
$('#gc-year')?.addEventListener('change', loadGestioneCommesse);

let gcMaCurrentCode = '';

async function archiveGcCommessaPrompt(code) {
  const row = gcRowsCache.find(x => x.commessa_key === code);
  if (!row) return;
  const note = window.prompt(`Spostare ${row.riferimento} (${row.cliente}) nello Storico AI?\nNota opzionale:`, '');
  if (note === null) return;
  try {
    const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(code)}/archive-storico`, {
      method: 'POST',
      body: JSON.stringify({ cliente: row.cliente || '', note: note.trim() })
    });
    if (!res.ok) {
      alert(res.error || 'Errore archiviazione nello Storico.');
      return;
    }
    $('#gc-merce-assoc-modal')?.classList.add('hidden');
    await loadGestioneCommesse();
  } catch (err) {
    alert(err.message || 'Errore archiviazione nello Storico.');
  }
}

async function applyGcMerceLink(code, payload) {
  try {
    const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(code)}/merce-link`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      alert(res.error || 'Errore aggiornamento associazione.');
      return;
    }
    await loadGestioneCommesse();
    if (!$('#gc-merce-assoc-modal')?.classList.contains('hidden')) {
      renderGcMerceAssocModalBody(code);
    }
  } catch (err) {
    alert(err.message || 'Errore aggiornamento associazione.');
  }
}

function renderGcMerceAssocModalBody(code) {
  const row = gcRowsCache.find(x => x.commessa_key === code);
  if (!row) return;
  const docLabels = { OC: 'OC', OF: 'OF/OdA', EM: 'EM', DDT: 'DDT uscita' };
  const manualLinks = Array.isArray(row.merce_manual_links) ? row.merce_manual_links : [];
  const candidates = Array.isArray(row.merce_candidati) ? row.merce_candidati : [];
  if ($('#gc-ma-title')) $('#gc-ma-title').textContent = `🔗 Associa documenti — ${row.riferimento}`;
  if ($('#gc-ma-subtitle')) $('#gc-ma-subtitle').textContent = `${row.cliente} · ${row.agente || ''}`;

  const manualBox = $('#gc-ma-manual-box');
  if (manualBox) {
    manualBox.innerHTML = manualLinks.length
      ? `<div style="font-weight:600;margin-bottom:4px">Associazioni/esclusioni manuali (${manualLinks.length})</div>
         <div class="table-wrap"><table class="data-table" style="font-size:12px"><tbody>
         ${manualLinks.map(ml => {
           const label = escapeHtml([docLabels[ml.doc_type] || ml.doc_type, ml.doc_number, ml.doc_date].filter(Boolean).join(' '));
           const badge = ml.status === 'rejected'
             ? '<span class="badge-err">Escluso</span>'
             : '<span class="badge-ok">Associato</span>';
           return `<tr>
             <td>${label}</td>
             <td>${escapeHtml(ml.supplier || ml.reference || '')}</td>
             <td>${badge}</td>
             <td style="text-align:right"><button type="button" class="btn-ghost gc-ma-remove" data-link-id="${escapeHtml(ml.id || '')}" data-type="${escapeHtml(ml.doc_type || '')}" data-gid="${escapeHtml(ml.giobby_id || '')}" data-did="${escapeHtml(ml.doc_id || '')}" style="font-size:11px;padding:1px 6px">Rimuovi</button></td>
           </tr>`;
         }).join('')}
         </tbody></table></div>`
      : '';
    manualBox.querySelectorAll('.gc-ma-remove').forEach(btn => {
      btn.addEventListener('click', () => applyGcMerceLink(code, {
        action: 'remove',
        link_id: btn.dataset.linkId,
        type: btn.dataset.type,
        giobby_id: btn.dataset.gid,
        doc_id: btn.dataset.did
      }));
    });
  }

  const candBox = $('#gc-ma-candidates-box');
  if (candBox) {
    candBox.innerHTML = candidates.length
      ? `<div style="font-weight:600;margin-bottom:4px">Documenti da verificare (${candidates.length})</div>
         <div class="table-wrap"><table class="data-table" style="font-size:12px"><tbody>
         ${candidates.map(c => {
           const label = escapeHtml([docLabels[c.type] || c.type, c.number, c.date].filter(Boolean).join(' '));
           const link = c.url ? `<a href="${escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>` : label;
           return `<tr>
             <td>${link}</td>
             <td>${escapeHtml(c.supplier || '')}${c.reference ? `<div class="muted-small">${escapeHtml(c.reference)}</div>` : ''}</td>
             <td style="text-align:right;white-space:nowrap">
               <button type="button" class="btn-primary gc-ma-cand-add" data-type="${escapeHtml(c.type)}" data-gid="${escapeHtml(c.id || '')}" data-num="${escapeHtml(c.number || '')}" data-date="${escapeHtml(c.date || '')}" data-sup="${escapeHtml(c.supplier || '')}" data-ref="${escapeHtml(c.reference || '')}" data-sede="${escapeHtml(c.sede || 'ROMAGNA')}" style="font-size:11px;padding:2px 8px">Associa</button>
               <button type="button" class="btn-ghost gc-ma-cand-rej" data-type="${escapeHtml(c.type)}" data-gid="${escapeHtml(c.id || '')}" data-num="${escapeHtml(c.number || '')}" data-date="${escapeHtml(c.date || '')}" data-sup="${escapeHtml(c.supplier || '')}" data-ref="${escapeHtml(c.reference || '')}" data-sede="${escapeHtml(c.sede || 'ROMAGNA')}" style="font-size:11px;padding:2px 8px">Scarta</button>
             </td>
           </tr>`;
         }).join('')}
         </tbody></table></div>`
      : '';
    const bindCand = (selector, status) => {
      candBox.querySelectorAll(selector).forEach(btn => {
        btn.addEventListener('click', () => applyGcMerceLink(code, {
          action: 'add',
          status,
          type: btn.dataset.type,
          giobby_id: btn.dataset.gid,
          number: btn.dataset.num,
          date: btn.dataset.date,
          supplier: btn.dataset.sup,
          reference: btn.dataset.ref,
          sede: btn.dataset.sede
        }));
      });
    };
    bindCand('.gc-ma-cand-add', 'active');
    bindCand('.gc-ma-cand-rej', 'rejected');
  }
}

async function runGcMerceDocSearch() {
  const q = $('#gc-ma-query')?.value?.trim() || '';
  const docType = $('#gc-ma-type')?.value || 'all';
  const box = $('#gc-ma-results');
  if (!box) return;
  box.innerHTML = 'Ricerca documenti Giobby...';
  try {
    const params = new URLSearchParams({ q, doc_type: docType, commessa_key: gcMaCurrentCode, limit: '30' });
    const res = await api(`/api/commerciale/gestione-commesse/search-merce-docs?${params.toString()}`);
    if (!res.ok || !Array.isArray(res.items) || !res.items.length) {
      box.innerHTML = '<span class="muted-small">Nessun documento trovato.</span>';
      return;
    }
    const docLabels = { OC: 'OC', OF: 'OF/OdA', EM: 'EM', DDT: 'DDT uscita' };
    box.innerHTML = `<div class="table-wrap" style="max-height:260px;overflow:auto"><table class="data-table" style="font-size:12px"><tbody>
      ${res.items.map(d => {
        const label = escapeHtml([docLabels[d.type] || d.type, d.number, d.date].filter(Boolean).join(' '));
        const link = d.url ? `<a href="${escapeHtml(d.url)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>` : label;
        return `<tr>
          <td style="white-space:nowrap">${link}</td>
          <td>${escapeHtml(d.supplier || '')}${d.reference ? `<div class="muted-small">${escapeHtml(d.reference)}</div>` : ''}</td>
          <td style="text-align:right"><button type="button" class="btn-primary gc-ma-pick" data-type="${escapeHtml(d.type)}" data-gid="${escapeHtml(d.giobby_id || '')}" data-did="${escapeHtml(d.doc_id || '')}" data-num="${escapeHtml(d.number || '')}" data-date="${escapeHtml(d.date || '')}" data-sup="${escapeHtml(d.supplier || '')}" data-ref="${escapeHtml(d.reference || '')}" data-sede="${escapeHtml(d.sede || 'ROMAGNA')}" style="font-size:11px;padding:2px 8px">Associa</button></td>
        </tr>`;
      }).join('')}
    </tbody></table></div>`;
    box.querySelectorAll('.gc-ma-pick').forEach(btn => {
      btn.addEventListener('click', () => applyGcMerceLink(gcMaCurrentCode, {
        action: 'add',
        status: 'active',
        type: btn.dataset.type,
        giobby_id: btn.dataset.gid,
        doc_id: btn.dataset.did,
        number: btn.dataset.num,
        date: btn.dataset.date,
        supplier: btn.dataset.sup,
        reference: btn.dataset.ref,
        sede: btn.dataset.sede
      }));
    });
  } catch (err) {
    box.innerHTML = `<span class="error-msg">${escapeHtml(err.message)}</span>`;
  }
}

function openGcMerceAssocModal(code) {
  gcMaCurrentCode = code;
  const row = gcRowsCache.find(x => x.commessa_key === code);
  if (!row) return;
  renderGcMerceAssocModalBody(code);
  if ($('#gc-ma-query')) $('#gc-ma-query').value = row.cliente || row.riferimento || '';
  if ($('#gc-ma-type')) $('#gc-ma-type').value = 'all';
  $('#gc-merce-assoc-modal')?.classList.remove('hidden');
  runGcMerceDocSearch();
}

$('#gc-ma-close')?.addEventListener('click', () => $('#gc-merce-assoc-modal')?.classList.add('hidden'));
$('#gc-ma-search')?.addEventListener('click', runGcMerceDocSearch);
$('#gc-ma-type')?.addEventListener('change', runGcMerceDocSearch);
$('#gc-ma-query')?.addEventListener('keydown', e => { if (e.key === 'Enter') runGcMerceDocSearch(); });
$('#gc-ma-archive')?.addEventListener('click', () => { if (gcMaCurrentCode) archiveGcCommessaPrompt(gcMaCurrentCode); });

async function loadCalendarioPose() {
  const q = $('#cal-search').value.trim();
  const soloConf = $('#cal-confermate').checked;
  const merce = $('#cal-merce')?.value || '';
  const posatoreSel = $('#cal-posatore');
  const posatore = posatoreSel?.value || '';
  const tbody = $('#cal-tbody');
  const summaryEl = $('#cal-summary');
  tbody.innerHTML = '<tr><td colspan="7">Caricamento calendario pose...</td></tr>';
  if (summaryEl) summaryEl.textContent = '';
  try {
    const data = await api(`/api/hub/calendario-pose?q=${encodeURIComponent(q)}&confermate=${soloConf}&merce=${encodeURIComponent(merce)}&posatore=${encodeURIComponent(posatore)}&limit=100`);
    if (posatoreSel && Array.isArray(data.posatori)) {
      const currentVal = posatoreSel.value;
      posatoreSel.innerHTML = [
        '<option value="">Posatore: Tutti</option>',
        '<option value="__assegnate__">👷 Assegnate</option>',
        '<option value="__da_assegnare__">⏳ Da assegnare</option>',
        ...data.posatori.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
      ].join('');
      if ([...posatoreSel.options].some(o => o.value === currentVal)) {
        posatoreSel.value = currentVal;
      }
    }
    if (summaryEl) {
      const shown = (data.pose || []).length;
      const tot = Number(data.totale_trovate ?? shown);
      summaryEl.textContent = tot > shown ? `${shown} di ${tot} pose` : `${tot} ${tot === 1 ? 'posa' : 'pose'}`;
    }
    if (!data.pose || data.pose.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7">Nessuna posa trovata.</td></tr>';
      return;
    }
    tbody.innerHTML = '';
    for (const p of data.pose) {
      const tr = document.createElement('tr');
      tr.style.cursor = 'pointer';
      const dateStr = p.data_fine && p.data_fine !== p.data_inizio ? `${p.data_inizio} → ${p.data_fine}` : p.data_inizio;
      tr.innerHTML = `
        <td><strong>${escapeHtml(dateStr || '-')}</strong></td>
        <td><strong>${escapeHtml(p.titolo)}</strong></td>
        <td><code>${escapeHtml(p.codice || '-')}</code></td>
        <td>${escapeHtml(p.posatore)}</td>
        <td>${escapeHtml(p.indirizzo || '-')}</td>
        <td>${p.confermato ? '<span class="badge-ok">✅ Confermata</span>' : '<span class="badge-warn">⏳ Prevista</span>'}</td>
        <td>${p.is_consegnato ? '✅ Consegnata' : '📦 In attesa'}</td>
      `;
      tr.addEventListener('click', () => {
        switchView('ai');
        sendQuestion(`Incrocia i dati del cantiere "${p.titolo}" (${p.codice || p.id}) con calendario posa, materiali e documenti Giobby.`);
      });
      tbody.appendChild(tr);
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#cal-refresh')?.addEventListener('click', loadCalendarioPose);
$('#cal-confermate')?.addEventListener('change', loadCalendarioPose);
$('#cal-merce')?.addEventListener('change', loadCalendarioPose);
$('#cal-posatore')?.addEventListener('change', loadCalendarioPose);
let calTimer = null;
$('#cal-search')?.addEventListener('input', () => {
  clearTimeout(calTimer);
  calTimer = setTimeout(loadCalendarioPose, 300);
});

const STORICO_STATE_BADGE = {
  SALDO_PAGATO: '<span class="badge-ok">✅ Saldo pagato (Pronta)</span>',
  FTV_DIRETTA_PAGATA: '<span class="badge-ok">✅ FTV pagata (Pronta)</span>',
  SALDO_DA_INCASSARE: '<span class="badge-warn">⏳ Saldo da incassare</span>',
  SOLO_ACCONTO: '<span class="badge-warn">📄 Solo acconto</span>',
  FTV_SENZA_CODICE: '<span class="muted-small">FTV senza INT/EST</span>',
  NESSUNA_FTV: '<span class="muted-small">Nessuna FTV</span>',
  GIA_IN_STORICO_AI: '<span class="badge-ok">🗄️ In Storico AI</span>'
};

function renderFtvBadges(items) {
  if (!items || items.length === 0) return '<span class="muted-small">-</span>';
  return items.map(it => {
    const cls = it.pay_state === 'pagata' ? 'badge-ok' : it.pay_state === 'parziale' ? 'badge-warn' : 'badge-err';
    const icon = it.pay_state === 'pagata' ? '🟢' : it.pay_state === 'parziale' ? '🟡' : '🔴';
    const label = it.pay_state === 'pagata' ? 'Pagata' : it.pay_state === 'parziale' ? 'Parziale' : 'Inviata';
    const docText = `FTV ${escapeHtml(it.doc_number || '?')}`;
    const docLink = it.giobby_url
      ? `<a href="${escapeHtml(it.giobby_url)}" target="_blank" rel="noopener noreferrer" title="Apri su Giobby" style="color:inherit;text-decoration:underline">${docText} ↗</a>`
      : docText;
    return `<div style="margin-bottom:3px"><span class="${cls}">${icon} ${docLink} · ${fmtEur(it.amount)} · ${label}</span> <span class="muted-small">(${escapeHtml(fmtDateIt(it.doc_date))})</span></div>`;
  }).join('');
}

function setStoricoDisplayMode(mode) {
  const isGrid = mode !== 'table';
  $('#storico-mode-grid')?.classList.toggle('active', isGrid);
  $('#storico-mode-table')?.classList.toggle('active', !isGrid);
  $('#storico-grid-wrap')?.classList.toggle('hidden', !isGrid);
  $('#storico-table-wrap')?.classList.toggle('hidden', isGrid);
}

function renderBillingCard(r) {
  const tot = Number(r.totale_fatturato) || 0;
  const inc = Number(r.totale_incassato) || 0;
  const daInc = Number(r.totale_da_incassare) || 0;
  const pct = tot > 0 ? Math.min(100, Math.round((inc / tot) * 100)) : 0;
  const stateHtml = STORICO_STATE_BADGE[r.stato_chiusura] || escapeHtml(r.stato_chiusura);
  const quoteDateHtml = r.data_preventivo ? ` · Prev. ${escapeHtml(fmtDateIt(r.data_preventivo))}` : '';

  const card = document.createElement('div');
  card.className = 'billing-card';
  card.innerHTML = `
    <div class="billing-card-head">
      <div>
        <div class="billing-card-client">${escapeHtml(r.cliente)}</div>
        <div class="billing-card-meta"><code>${escapeHtml(r.commessa)}</code>${quoteDateHtml} · ${escapeHtml(String(r.anno))} · ${escapeHtml(r.tipo_lavoro)}</div>
      </div>
      <div>${stateHtml}</div>
    </div>
    <div class="billing-kpis">
      <div>
        <div class="billing-kpi-label">Fatturato</div>
        <div class="billing-kpi-val">${fmtEur(tot)}</div>
      </div>
      <div>
        <div class="billing-kpi-label">Incassato (${pct}%)</div>
        <div class="billing-kpi-val pos">${fmtEur(inc)}</div>
      </div>
      <div>
        <div class="billing-kpi-label">Da Incassare</div>
        <div class="billing-kpi-val ${daInc > 0 ? 'neg' : ''}">${fmtEur(daInc)}</div>
      </div>
    </div>
    <div class="billing-progress" title="Incassato ${pct}%">
      <div class="billing-progress-bar" style="width:${pct}%"></div>
    </div>
    <div class="billing-steps">
      <div class="billing-step">
        <div class="billing-step-title">1° Acconto</div>
        <div>${renderFtvBadges(r.acconti_1_items)}</div>
      </div>
      <div class="billing-step">
        <div class="billing-step-title">2° Acconto</div>
        <div>${renderFtvBadges(r.acconti_2_items)}</div>
      </div>
      <div class="billing-step">
        <div class="billing-step-title">Saldo</div>
        <div>${renderFtvBadges(r.saldo_items)}</div>
      </div>
      <div class="billing-step">
        <div class="billing-step-title">Altre FTV</div>
        <div>${renderFtvBadges(r.altre_ftv_items)}</div>
      </div>
    </div>
    <div style="display:flex;gap:6px;margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.08);justify-content:flex-end;flex-wrap:wrap">
      ${renderSpostaDropdownHtml('padding:4px 9px;font-size:12px')}
    </div>
  `;
  wireSpostaDropdown(card, {
    id: r.commessa_key || r.commessa,
    quote_code: r.commessa,
    client_name: r.cliente || '',
    tipo_lavoro: r.tipo_lavoro || '',
    ftv_amount: tot
  });
  return card;
}

async function moveCommessaFromCard(commessaData, target) {
  const label = `${commessaData.quote_code || commessaData.id}${commessaData.client_name ? ' — ' + commessaData.client_name : ''}`;
  const scopeMap = {
    storico: { scope: 'amministrazione', label: 'Storico Amministrazione' },
    storico_amministrazione: { scope: 'amministrazione', label: 'Storico Amministrazione' },
    storico_magazzino: { scope: 'magazzino', label: 'Storico Magazzino' },
    storico_cantiere: { scope: 'cantiere', label: 'Storico Cantiere' }
  };
  const isStoricoTarget = Boolean(scopeMap[target]);
  const destName = isStoricoTarget ? scopeMap[target].label : 'Archivio Rimanenze';
  if (!confirm(`Spostare "${label}" in ${destName}?\nVerrà tolta dall'elenco Assistente AI.`)) return;
  try {
    const endpoint = isStoricoTarget ? '/api/hub/commessa/move-to-storico' : '/api/hub/commessa/move-to-rimanenza';
    const payload = isStoricoTarget
      ? { ...commessaData, storico_scope: scopeMap[target].scope }
      : commessaData;
    const res = await api(endpoint, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const presences = Array.isArray(res.presences) ? res.presences : [];
    if (presences.length > 0) {
      const lines = presences.map(p => `• ${p.app}: ${p.dettaglio}`).join('\n');
      alert(`Spostata in ${destName} e tolta dall'elenco AI.\n\n⚠️ La commessa è ancora presente in questi altri punti:\n${lines}`);
    } else {
      alert(`Spostata in ${destName} e tolta dall'elenco AI. Nessun'altra presenza rilevata.`);
    }
    await Promise.all([
      loadExplorer(),
      state.activeView === 'storico-ai' ? loadStoricoAiView() : Promise.resolve(),
      state.activeView === 'rimanenze-resi' ? loadRimanenzeResi() : Promise.resolve()
    ]);
  } catch (err) {
    alert(`Errore spostamento: ${err.message}`);
  }
}

async function loadStoricoAiView() {
  await Promise.all([loadStoricoAiPreview(), loadStoricoAiArchived()]);
}

async function loadStoricoAiPreview() {
  const q = $('#storico-search')?.value.trim() || '';
  const filter = $('#storico-filter')?.value || 'all';
  const tbody = $('#storico-preview-tbody');
  const grid = $('#storico-grid-wrap');
  const confirmBtn = $('#storico-confirm-btn');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="13">Analisi fatturazione e pagamenti 2025/2026 in corso...</td></tr>';
  if (grid) grid.innerHTML = '<div class="muted-small">Analisi fatturazione e pagamenti 2025/2026 in corso...</div>';
  try {
    const data = await api(`/api/hub/storico-ai/preview?fromYear=2025&toYear=2026&q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter)}`);
    const s = data.summary || {};
    $('#storico-summary').innerHTML = `
      <div class="summary-card"><span>Fatturato 2025–26</span><strong>${fmtEur(s.totale_fatturato_eur)}</strong></div>
      <div class="summary-card"><span>Totale Incassato</span><strong class="pos">${fmtEur(s.totale_incassato_eur)}</strong></div>
      <div class="summary-card"><span>Acconti da incassare</span><strong class="neg">${fmtEur(s.acconti_da_incassare_eur)} (${s.acconti_da_incassare || 0})</strong></div>
      <div class="summary-card"><span>Saldi da incassare</span><strong class="neg">${fmtEur(s.saldi_da_incassare_eur)} (${s.saldo_da_incassare || 0})</strong></div>
      <div class="summary-card"><span>Pronte Storico AI</span><strong class="pos">${s.pronte_per_storico_ai || 0}</strong></div>
    `;
    const eligibleCount = Number(data.eligible_count) || 0;
    if (confirmBtn) {
      confirmBtn.disabled = eligibleCount === 0;
      confirmBtn.textContent = `✅ Conferma Archiviazione in Storico AI (${eligibleCount})`;
    }
    const rows = data.rows || [];
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="13">Nessuna commessa trovata per i filtri selezionati.</td></tr>';
      if (grid) grid.innerHTML = '<div class="muted-small">Nessuna commessa trovata per i filtri selezionati.</div>';
      return;
    }
    tbody.innerHTML = '';
    if (grid) grid.innerHTML = '';
    for (const r of rows.slice(0, 200)) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><code>${escapeHtml(r.commessa)}</code></td>
        <td><strong>${escapeHtml(r.cliente)}</strong></td>
        <td>${escapeHtml(String(r.anno))}</td>
        <td>${escapeHtml(r.tipo_lavoro)}</td>
        <td>${renderFtvBadges(r.acconti_1_items)}</td>
        <td>${renderFtvBadges(r.acconti_2_items)}</td>
        <td>${renderFtvBadges(r.saldo_items)}</td>
        <td>${renderFtvBadges(r.altre_ftv_items)}</td>
        <td>${fmtEur(r.totale_fatturato)}</td>
        <td class="pos">${fmtEur(r.totale_incassato)}</td>
        <td class="${r.totale_da_incassare > 0 ? 'neg' : ''}">${fmtEur(r.totale_da_incassare)}</td>
        <td>${STORICO_STATE_BADGE[r.stato_chiusura] || escapeHtml(r.stato_chiusura)}</td>
        <td>${renderSpostaDropdownHtml('padding:3px 7px;font-size:11px')}</td>
      `;
      wireSpostaDropdown(tr, {
        id: r.commessa_key || r.commessa,
        quote_code: r.commessa,
        client_name: r.cliente || '',
        tipo_lavoro: r.tipo_lavoro || '',
        ftv_amount: Number(r.totale_fatturato) || 0
      });
      tbody.appendChild(tr);
      if (grid) grid.appendChild(renderBillingCard(r));
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="13" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
    if (grid) grid.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

let _activeStoricoTab = 'all';
let _lastStoricoTreData = null;

function applyStoricoTreTabVisibility() {
  const sec = _activeStoricoTab || 'all';
  document.querySelectorAll('.storico-tre-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.storicoTab === sec);
  });
  $('#storico-card-amministrazione')?.classList.toggle('hidden', sec !== 'all' && sec !== 'amministrazione');
  $('#storico-card-magazzino')?.classList.toggle('hidden', sec !== 'all' && sec !== 'magazzino');
  $('#storico-card-cantiere')?.classList.toggle('hidden', sec !== 'all' && sec !== 'cantiere');
}

function renderDocLinksInline(docs = []) {
  if (!Array.isArray(docs) || docs.length === 0) return '-';
  return docs.map(d => fmtDocLink(d.number || '-', d.giobby_url)).join(', ');
}

function renderStoricoTreTables(data) {
  if (!data) return;
  const counts = data.counts || {};
  if ($('#storico-cnt-amm')) $('#storico-cnt-amm').textContent = String(counts.amministrazione ?? 0);
  if ($('#storico-cnt-mag')) $('#storico-cnt-mag').textContent = String(counts.magazzino ?? 0);
  if ($('#storico-cnt-cant')) $('#storico-cnt-cant').textContent = String(counts.cantiere ?? 0);
  if ($('#storico-badge-amm')) $('#storico-badge-amm').textContent = `(${counts.amministrazione ?? 0})`;
  if ($('#storico-badge-mag')) $('#storico-badge-mag').textContent = `(${counts.magazzino ?? 0})`;
  if ($('#storico-badge-cant')) $('#storico-badge-cant').textContent = `(${counts.cantiere ?? 0})`;

  const bindRestore = (container) => {
    container.querySelectorAll('.btn-restore-storico[data-key]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.key;
        if (!key) return;
        await api(`/api/hub/storico-ai/${encodeURIComponent(key)}`, { method: 'DELETE' });
        await loadStoricoAiView();
      });
    });
  };

  // 1. Storico Amministrazione
  const ammBody = $('#storico-amm-tbody');
  if (ammBody) {
    const list = data.amministrazione || [];
    if (list.length === 0) {
      ammBody.innerHTML = '<tr><td colspan="10" class="muted-small">Nessuna commessa in Storico Amministrazione (INTSAL/ESTSAL pagato).</td></tr>';
    } else {
      ammBody.innerHTML = list.slice(0, 300).map(it => `
        <tr>
          <td><code>${escapeHtml(it.commessa)}</code></td>
          <td><strong>${escapeHtml(it.cliente || '-')}</strong></td>
          <td>${escapeHtml(it.agente || '-')}</td>
          <td>${escapeHtml(it.sede || '-')}</td>
          <td><code>${escapeHtml(it.saldo_code || '-')}</code></td>
          <td>${fmtDocLink(it.ftv_number || '-', it.giobby_url)}</td>
          <td>${escapeHtml(it.ftv_date || '-')}</td>
          <td>${fmtEur(it.ftv_amount)}</td>
          <td><span class="badge-ok">${escapeHtml(it.condizione || 'Pagato')}</span></td>
          <td>${it.can_restore ? `<button class="btn-ghost btn-restore-storico" data-key="${escapeHtml(it.commessa_key)}" type="button">Ripristina</button>` : ''}</td>
        </tr>
      `).join('');
      bindRestore(ammBody);
    }
  }

  // 2. Storico Magazzino
  const magBody = $('#storico-mag-tbody');
  if (magBody) {
    const list = data.magazzino || [];
    if (list.length === 0) {
      magBody.innerHTML = '<tr><td colspan="10" class="muted-small">Nessuna commessa in Storico Magazzino (OF + EM con DDT uscita).</td></tr>';
    } else {
      magBody.innerHTML = list.slice(0, 300).map(it => `
        <tr>
          <td><code>${escapeHtml(it.commessa)}</code></td>
          <td><strong>${escapeHtml(it.cliente || '-')}</strong></td>
          <td>${escapeHtml(it.agente || '-')}</td>
          <td>${escapeHtml(it.sede || '-')}</td>
          <td>${it.of_count > 0 ? `<strong>${it.of_count}</strong> (${renderDocLinksInline(it.of_docs)})` : '0'}</td>
          <td>${it.em_count > 0 ? `<strong>${it.em_count}</strong> (${renderDocLinksInline(it.em_docs)})` : '0'}</td>
          <td>${it.ddt_count > 0 ? `<strong>${it.ddt_count}</strong> (${renderDocLinksInline(it.ddt_docs)})` : '0'}</td>
          <td>${escapeHtml(it.ultimo_ddt || '-')}</td>
          <td><span class="badge-ok">${escapeHtml(it.condizione || 'OF+EM con DDT')}</span></td>
          <td>${it.can_restore ? `<button class="btn-ghost btn-restore-storico" data-key="${escapeHtml(it.commessa_key)}" type="button">Ripristina</button>` : ''}</td>
        </tr>
      `).join('');
      bindRestore(magBody);
    }
  }

  // 3. Storico Cantiere
  const cantBody = $('#storico-cant-tbody');
  if (cantBody) {
    const list = data.cantiere || [];
    if (list.length === 0) {
      cantBody.innerHTML = '<tr><td colspan="8" class="muted-small">Nessuna commessa in Storico Cantiere (cantiere finito).</td></tr>';
    } else {
      cantBody.innerHTML = list.slice(0, 400).map(it => `
        <tr>
          <td><code>${escapeHtml(it.commessa)}</code></td>
          <td><strong>${escapeHtml(it.cliente || '-')}</strong></td>
          <td>${escapeHtml(it.indirizzo || '-')}</td>
          <td>${escapeHtml(it.posatore || '-')}</td>
          <td>${escapeHtml(it.agente || '-')}</td>
          <td>${escapeHtml(it.data_fine || '-')}</td>
          <td><span class="badge-ok">${escapeHtml(it.stato_cantiere || 'FINITO')}</span></td>
          <td>${it.can_restore ? `<button class="btn-ghost btn-restore-storico" data-key="${escapeHtml(it.commessa_key)}" type="button">Ripristina</button>` : ''}</td>
        </tr>
      `).join('');
      bindRestore(cantBody);
    }
  }

  applyStoricoTreTabVisibility();
}

async function loadStoricoAiArchived() {
  const ammBody = $('#storico-amm-tbody');
  const magBody = $('#storico-mag-tbody');
  const cantBody = $('#storico-cant-tbody');
  if (!ammBody && !magBody && !cantBody) return;
  const q = $('#storico-tre-search')?.value.trim() || '';
  if (!_lastStoricoTreData) {
    if (ammBody) ammBody.innerHTML = '<tr><td colspan="10" class="muted-small">Caricamento Storico Amministrazione...</td></tr>';
    if (magBody) magBody.innerHTML = '<tr><td colspan="10" class="muted-small">Caricamento Storico Magazzino...</td></tr>';
    if (cantBody) cantBody.innerHTML = '<tr><td colspan="8" class="muted-small">Caricamento Storico Cantiere...</td></tr>';
  }
  try {
    const data = await api(`/api/hub/storico-ai/elenchi?q=${encodeURIComponent(q)}`);
    _lastStoricoTreData = data;
    renderStoricoTreTables(data);
  } catch (err) {
    const msg = `<tr><td colspan="10" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
    if (ammBody) ammBody.innerHTML = msg;
    if (magBody) magBody.innerHTML = msg;
    if (cantBody) cantBody.innerHTML = msg;
  }
}

document.querySelectorAll('.storico-tre-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    _activeStoricoTab = btn.dataset.storicoTab || 'all';
    applyStoricoTreTabVisibility();
  });
});

let _storicoTreTimer = null;
$('#storico-tre-search')?.addEventListener('input', () => {
  clearTimeout(_storicoTreTimer);
  _storicoTreTimer = setTimeout(loadStoricoAiArchived, 250);
});

$('#storico-tre-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#storico-tre-search')?.value.trim() || '';
  const sec = _activeStoricoTab || 'all';
  const fname = sec === 'all' ? 'storico_3_elenchi.xlsx' : `storico_${sec}.xlsx`;
  try {
    await downloadCsvWithAuth(
      `/api/hub/storico-ai/elenchi/export.xlsx?section=${encodeURIComponent(sec)}&q=${encodeURIComponent(q)}`,
      fname
    );
  } catch (err) {
    alert(err.message);
  }
});

$('#storico-mode-grid')?.addEventListener('click', () => setStoricoDisplayMode('grid'));
$('#storico-mode-table')?.addEventListener('click', () => setStoricoDisplayMode('table'));
$('#storico-preview-btn')?.addEventListener('click', loadStoricoAiPreview);
$('#storico-filter')?.addEventListener('change', loadStoricoAiPreview);
$('#storico-export-csv')?.addEventListener('click', async () => {
  const q = $('#storico-search')?.value.trim() || '';
  const filter = $('#storico-filter')?.value || 'all';
  try {
    await downloadCsvWithAuth(
      `/api/hub/storico-ai/export.csv?fromYear=2025&toYear=2026&q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter)}`,
      'fatturazione_storico_ai_2025_2026.csv'
    );
  } catch (err) {
    alert(err.message);
  }
});
$('#storico-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#storico-search')?.value.trim() || '';
  const filter = $('#storico-filter')?.value || 'all';
  try {
    await downloadCsvWithAuth(
      `/api/hub/storico-ai/export.xlsx?fromYear=2025&toYear=2026&q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter)}`,
      'fatturazione_storico_ai_2025_2026.xlsx'
    );
  } catch (err) {
    alert(err.message);
  }
});
let storicoTimer = null;
$('#storico-search')?.addEventListener('input', () => {
  clearTimeout(storicoTimer);
  storicoTimer = setTimeout(loadStoricoAiPreview, 300);
});
$('#storico-confirm-btn')?.addEventListener('click', async () => {
  const btn = $('#storico-confirm-btn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    await api('/api/hub/storico-ai/confirm', {
      method: 'POST',
      body: JSON.stringify({ fromYear: 2025, toYear: 2026 })
    });
    await loadStoricoAiView();
  } catch (err) {
    alert(err.message);
  }
});

function getInvCommessaKey(it) {
  if (it.possibile_uscito?.cliente) return `CLI:${it.possibile_uscito.cliente.trim().toUpperCase()}`;
  const isBancale = /bancale/i.test(it.categoria || '');
  if (!isBancale) return `ROW:${it.rettifica_key || it.codice}`;
  const stop = new Set([
    'par', 'parq', 'parquet', 'par1', 'par2', 'batt', 'battiscopa', 'bt', 'grit', 'spc',
    'deck', 'decking', 'deking', 'scala', 'soglia', 'colla', 'clip', 'clips', 'listelli',
    'listello', 'materassino', 'lamin', 'lam', 'srl', 'srls', 'srsl', 'spa', 'sas', 'snc',
    'rif', 'agg', 'integr', 'intg', 'basamento', 'special', 'pt', 'eb', '1200', '1400',
    '3590', '1405', '14', 'tiziani14', 'tiziano'
  ]);
  const words = String(it.codice || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !stop.has(w) && !/^\d+$/.test(w));
  if (words.length === 0) return `ROW:${it.rettifica_key || it.codice}`;
  return `IW:${words.slice(0, 2).join(' ').toUpperCase()}`;
}

function renderInventarioGroupedRows(tbody, list) {
  if (!list || list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9">Nessun articolo trovato con i filtri selezionati.</td></tr>';
    return;
  }
  const groups = new Map();
  for (const it of list) {
    const k = getInvCommessaKey(it);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const entries = [...groups.entries()].map(([key, items]) => {
    const totalVal = items.reduce((s, x) => s + Number(x.valore_totale || 0), 0);
    return { key, items, totalVal };
  }).sort((a, b) => b.totalVal - a.totalVal);

  const singletons = [];
  tbody.innerHTML = '';
  for (const grp of entries) {
    if (grp.items.length === 1) {
      singletons.push(grp.items[0]);
      continue;
    }
    const first = grp.items[0];
    const label = grp.key.replace(/^(CLI:|IW:)/, '');
    const ums = [...new Set(grp.items.map(x => x.um).filter(Boolean))];
    const totalQty = ums.length === 1 ? grp.items.reduce((s, x) => s + Number(x.giacenza || 0), 0) : null;
    const pu = grp.items.find(x => x.possibile_uscito)?.possibile_uscito;
    const rif = grp.items.find(x => x.giobby_rif)?.giobby_rif || '';
    const allExcluded = grp.items.every(x => x.escluso);
    const outHtml = pu
      ? `<div class="badge-warn" style="font-size:11.5px;margin-top:2px">⚠️ Possibile uscito: <strong>${escapeHtml(pu.cliente)}</strong> (${escapeHtml(pu.commessa || '-')} · ${escapeHtml(pu.stato)})</div>`
      : '';
    const rifHtml = rif
      ? `<div class="muted-small" style="font-size:11px;margin-top:2px">🔗 Rif. Giobby: ${escapeHtml(rif)}</div>`
      : '';
    const subLines = grp.items.map(x => `• <code>${escapeHtml(x.codice)}</code>: ${escapeHtml(x.descrizione)} (${Number(x.giacenza || 0).toLocaleString('it-IT', { maximumFractionDigits: 2 })} ${escapeHtml(x.um)} · ${fmtEur(x.valore_totale)})`).join('<br>');

    const tr = document.createElement('tr');
    if (allExcluded) tr.style.opacity = '0.5';
    tr.innerHTML = `
      <td><span class="badge-warn">📁 COMMESSA (${grp.items.length})</span><div class="muted-small" style="margin-top:3px">${escapeHtml(label)}</div></td>
      <td><strong>${escapeHtml(label)}</strong>${outHtml}${rifHtml}<div class="muted-small" style="font-size:11px;margin-top:4px;line-height:1.45">${subLines}</div></td>
      <td class="muted-small">${escapeHtml(first.categoria)}</td>
      <td>${ums.length === 1 ? escapeHtml(ums[0]) : 'Miste'}</td>
      <td><strong>${totalQty !== null ? totalQty.toLocaleString('it-IT', { maximumFractionDigits: 2 }) : `${grp.items.length} righe`}</strong></td>
      <td class="muted-small">-</td>
      <td class="${allExcluded ? 'muted-small' : 'pos'}"><strong>${fmtEur(grp.totalVal)}</strong></td>
      <td class="muted-small">Accorpato</td>
      <td style="white-space:nowrap">
        ${!allExcluded ? '<button class="btn-ghost btn-inv-group-exclude" type="button" title="Escludi tutta la commessa dal bilancio">🗄️ Tutto</button>' : ''}
      </td>
    `;
    tr.querySelector('.btn-inv-group-exclude')?.addEventListener('click', async () => {
      try {
        for (const it of grp.items) {
          if (it.escluso) continue;
          const note = pu
            ? `Spostato in Storico (Commessa ${label}): ${pu.cliente} (${pu.stato})`
            : `Spostato in Storico (Commessa accorpata ${label})`;
          await api('/api/hub/inventario-bilancio/rettifica', {
            method: 'POST',
            body: JSON.stringify({
              magazzino_cod: it.magazzino_cod,
              codice: it.codice,
              giacenza: it.giacenza,
              prezzo_unitario: it.prezzo_unitario,
              exclude: true,
              note
            })
          });
        }
        await loadInventarioBilancio(false, { preserveScroll: true });
      } catch (err) {
        alert(`Errore esclusione commessa: ${err.message}`);
      }
    });
    tbody.appendChild(tr);
  }
  if (singletons.length > 0) {
    const fragTbody = document.createElement('tbody');
    renderInventarioRows(fragTbody, singletons);
    while (fragTbody.firstChild) tbody.appendChild(fragTbody.firstChild);
  }
}

function renderInventarioRows(tbody, list) {
  if (!tbody) return;
  if (!list || list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9">Nessun articolo trovato.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const it of list) {
    const tr = document.createElement('tr');
    if (it.escluso) tr.style.opacity = '0.5';
    const noteHtml = it.rettifica_note ? `<div class="muted-small">📝 ${escapeHtml(it.rettifica_note)}</div>` : '';
    const outHtml = it.possibile_uscito
      ? `<div class="badge-warn" style="font-size:11.5px;margin-top:2px">⚠️ Possibile uscito: <strong>${escapeHtml(it.possibile_uscito.cliente)}</strong> (${escapeHtml(it.possibile_uscito.commessa || '-')} · ${escapeHtml(it.possibile_uscito.stato)})</div>`
      : '';
    const rifHtml = it.giobby_rif
      ? `<div class="muted-small" style="font-size:11px;margin-top:2px">🔗 Rif. Giobby: ${escapeHtml(it.giobby_rif)}</div>`
      : '';
    tr.innerHTML = `
      <td><code>${escapeHtml(it.codice)}</code></td>
      <td><strong>${escapeHtml(it.descrizione)}</strong>${outHtml}${rifHtml}${noteHtml}</td>
      <td class="muted-small">${escapeHtml(it.categoria)}</td>
      <td>${escapeHtml(it.um)}</td>
      <td><strong>${Number(it.giacenza || 0).toLocaleString('it-IT', { maximumFractionDigits: 2 })}</strong>${it.rettificato ? ' <span class="badge-warn">Rett.</span>' : ''}</td>
      <td>${it.senza_prezzo ? '<span class="badge-err">N/D</span>' : fmtEur(it.prezzo_unitario)}</td>
      <td class="${it.senza_prezzo || it.escluso ? 'muted-small' : 'pos'}"><strong>${fmtEur(it.valore_totale)}</strong></td>
      <td class="muted-small">${escapeHtml(it.fonte_prezzo)}</td>
      <td style="white-space:nowrap">
        <button class="btn-ghost btn-inv-edit" type="button" title="Rettifica">✏️</button>
        ${!it.escluso ? '<button class="btn-ghost btn-inv-quick-exclude" type="button" title="Sposta in Storico / Escludi dal bilancio">🗄️</button>' : ''}
        ${it.rettificato ? '<button class="btn-ghost btn-inv-reset" type="button" title="Ripristina Giobby">↩️</button>' : ''}
      </td>
    `;
    tr.querySelector('.btn-inv-quick-exclude')?.addEventListener('click', async () => {
      try {
        const pu = it.possibile_uscito;
        const note = pu
          ? `Spostato in Storico: cliente ${pu.cliente} (${pu.commessa || '-'} · ${pu.stato})`
          : 'Spostato in Storico Inventario';
        await api('/api/hub/inventario-bilancio/rettifica', {
          method: 'POST',
          body: JSON.stringify({
            magazzino_cod: it.magazzino_cod,
            codice: it.codice,
            giacenza: it.giacenza,
            prezzo_unitario: it.prezzo_unitario,
            exclude: true,
            note
          })
        });
        await loadInventarioBilancio(false, { preserveScroll: true });
      } catch (err) {
        alert(`Errore spostamento in storico: ${err.message}`);
      }
    });
    tr.querySelector('.btn-inv-edit')?.addEventListener('click', () => {
      $('#inv-ret-title').textContent = `Rettifica: ${it.codice} (${it.magazzino_cod})`;
      $('#inv-ret-mag').value = it.magazzino_cod;
      $('#inv-ret-cod').value = it.codice;
      $('#inv-ret-qty').value = it.giacenza;
      $('#inv-ret-price').value = it.prezzo_unitario;
      $('#inv-ret-exclude').checked = Boolean(it.escluso);
      $('#inv-ret-note').value = it.rettifica_note || '';
      $('#inv-rettifica-modal').classList.remove('hidden');
    });
    tr.querySelector('.btn-inv-reset')?.addEventListener('click', async () => {
      await api(`/api/hub/inventario-bilancio/rettifica/${encodeURIComponent(it.rettifica_key)}`, { method: 'DELETE' });
      await loadInventarioBilancio(false, { preserveScroll: true });
    });
    tbody.appendChild(tr);
  }
}

async function loadInventarioBilancio(forceRefresh = false, { preserveScroll = false } = {}) {
  const q = $('#inv-search')?.value.trim() || '';
  const storage = $('#inv-storage')?.value || 'all';
  const onlyNoPrice = Boolean($('#inv-no-price')?.checked);
  const includeExcluded = Boolean($('#inv-include-excluded')?.checked);
  const onlyPossibleOut = Boolean($('#inv-possible-out')?.checked);
  const groupCommesse = Boolean($('#inv-group-commesse')?.checked);
  const tbodyG26 = $('#inv-tbody-g26');
  const tbodyMb = $('#inv-tbody-mb');
  const cardG26 = $('#inv-card-g26');
  const cardMb = $('#inv-card-mb');
  if (!tbodyG26 || !tbodyMb) return;

  const savedWinX = preserveScroll ? window.scrollX : 0;
  const savedWinY = preserveScroll ? window.scrollY : 0;
  const scrollWrapMb = preserveScroll ? tbodyMb.closest('.table-wrap, .table-scroll, .card') : null;
  const savedWrapTop = scrollWrapMb ? scrollWrapMb.scrollTop : 0;

  if (cardG26) cardG26.classList.toggle('hidden', storage === 'MB');
  if (cardMb) cardMb.classList.toggle('hidden', storage === 'G26');
  if (!preserveScroll) {
    tbodyG26.innerHTML = '<tr><td colspan="9">Caricamento G26 da Giobby...</td></tr>';
    tbodyMb.innerHTML = '<tr><td colspan="9">Caricamento Magazzino Base da Giobby...</td></tr>';
  }

  try {
    const data = await api(`/api/hub/inventario-bilancio?storage=${encodeURIComponent(storage)}&q=${encodeURIComponent(q)}&onlyNoPrice=${onlyNoPrice}&includeExcluded=true&onlyPossibleOut=${onlyPossibleOut}&refresh=${forceRefresh}&limit=1500`);
    const s = data.summary || {};
    const allItems = data.items || [];
    const excludedItems = allItems.filter(x => x.escluso);
    const visibleItems = includeExcluded ? allItems : allItems.filter(x => !x.escluso);

    $('#inv-summary').innerHTML = `
      <div class="summary-card"><span>Valore Totale Bilancio</span><strong class="pos">${fmtEur(s.valore_totale_bilancio)}</strong></div>
      <div class="summary-card"><span>G26 Giacenza 26 (${s.g26_articoli || 0} art.)</span><strong>${fmtEur(s.g26_valore)}</strong></div>
      <div class="summary-card"><span>MB Magazzino Base (${s.mb_articoli || 0} art.)</span><strong>${fmtEur(s.mb_valore)}</strong></div>
      <div class="summary-card"><span>Articoli Attivi</span><strong>${(s.g26_articoli || 0) + (s.mb_articoli || 0)}</strong></div>
      <div class="summary-card"><span>Possibili Usciti</span><strong class="badge-warn">${s.possibili_usciti || 0}</strong></div>
      <div class="summary-card"><span>In Storico / Esclusi</span><strong>${excludedItems.length}</strong></div>
      <div class="summary-card"><span>Senza Prezzo</span><strong class="${s.articoli_senza_prezzo > 0 ? 'neg' : ''}">${s.articoli_senza_prezzo || 0}</strong></div>
    `;
    const g26Items = visibleItems.filter(x => x.magazzino_cod === 'G26');
    const mbItems = visibleItems.filter(x => x.magazzino_cod === 'MB');

    if ($('#inv-title-g26')) {
      $('#inv-title-g26').textContent = `📦 G26 — GIACENZA 26 (${g26Items.length} articoli · ${fmtEur(s.g26_valore)})`;
    }
    if ($('#inv-title-mb')) {
      $('#inv-title-mb').textContent = `🏭 MB — MAGAZZINO BASE PR (${mbItems.length} articoli · ${fmtEur(s.mb_valore)})`;
    }

    if (groupCommesse) {
      renderInventarioGroupedRows(tbodyG26, g26Items);
      renderInventarioGroupedRows(tbodyMb, mbItems);
    } else {
      renderInventarioRows(tbodyG26, g26Items);
      renderInventarioRows(tbodyMb, mbItems);
    }

    const cardStorico = $('#inv-card-storico');
    const tbodyStorico = $('#inv-tbody-storico');
    if (cardStorico && tbodyStorico) {
      cardStorico.classList.toggle('hidden', excludedItems.length === 0);
      if ($('#inv-title-storico')) {
        $('#inv-title-storico').textContent = `🗄️ Storico Inventario / Articoli Esclusi dal Bilancio (${excludedItems.length})`;
      }
      tbodyStorico.innerHTML = '';
      for (const it of excludedItems) {
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td><code>${escapeHtml(it.magazzino_cod)}</code></td>
          <td><code>${escapeHtml(it.codice)}</code></td>
          <td><strong>${escapeHtml(it.descrizione)}</strong></td>
          <td>${Number(it.giacenza || 0).toLocaleString('it-IT', { maximumFractionDigits: 2 })} ${escapeHtml(it.um)}</td>
          <td class="muted-small">${escapeHtml(it.rettifica_note || '-')}</td>
          <td><button class="btn-ghost btn-inv-restore" type="button">↩️ Ripristina</button></td>
        `;
        tr.querySelector('.btn-inv-restore')?.addEventListener('click', async () => {
          await api(`/api/hub/inventario-bilancio/rettifica/${encodeURIComponent(it.rettifica_key)}`, { method: 'DELETE' });
          await loadInventarioBilancio(false, { preserveScroll: true });
        });
        tbodyStorico.appendChild(tr);
      }
    }
    if (preserveScroll) {
      requestAnimationFrame(() => {
        if (scrollWrapMb) scrollWrapMb.scrollTop = savedWrapTop;
        window.scrollTo(savedWinX, savedWinY);
      });
    }
  } catch (err) {
    tbodyG26.innerHTML = `<tr><td colspan="9" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
    tbodyMb.innerHTML = `<tr><td colspan="9" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#inv-ret-cancel')?.addEventListener('click', () => $('#inv-rettifica-modal')?.classList.add('hidden'));
$('#inv-ret-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/hub/inventario-bilancio/rettifica', {
      method: 'POST',
      body: JSON.stringify({
        magazzino_cod: $('#inv-ret-mag').value,
        codice: $('#inv-ret-cod').value,
        giacenza: $('#inv-ret-qty').value,
        prezzo_unitario: $('#inv-ret-price').value,
        exclude: $('#inv-ret-exclude').checked,
        note: $('#inv-ret-note').value
      })
    });
    $('#inv-rettifica-modal').classList.add('hidden');
    await loadInventarioBilancio(false, { preserveScroll: true });
  } catch (err) {
    alert(err.message);
  }
});

$('#inv-refresh')?.addEventListener('click', () => loadInventarioBilancio(true));
$('#inv-storage')?.addEventListener('change', () => loadInventarioBilancio(false));
$('#inv-no-price')?.addEventListener('change', () => loadInventarioBilancio(false));
$('#inv-include-excluded')?.addEventListener('change', () => loadInventarioBilancio(false));
$('#inv-possible-out')?.addEventListener('change', () => loadInventarioBilancio(false));
$('#inv-group-commesse')?.addEventListener('change', () => loadInventarioBilancio(false));
let invTimer = null;
$('#inv-search')?.addEventListener('input', () => {
  clearTimeout(invTimer);
  invTimer = setTimeout(() => loadInventarioBilancio(false), 300);
});
$('#inv-export-csv')?.addEventListener('click', async () => {
  const q = $('#inv-search')?.value.trim() || '';
  const storage = $('#inv-storage')?.value || 'all';
  const onlyNoPrice = Boolean($('#inv-no-price')?.checked);
  try {
    await downloadCsvWithAuth(
      `/api/hub/inventario-bilancio/export.csv?storage=${encodeURIComponent(storage)}&q=${encodeURIComponent(q)}&onlyNoPrice=${onlyNoPrice}`,
      'inventario_bilancio_g26_mb.csv'
    );
  } catch (err) {
    alert(err.message);
  }
});
$('#inv-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#inv-search')?.value.trim() || '';
  const storage = $('#inv-storage')?.value || 'all';
  const onlyNoPrice = Boolean($('#inv-no-price')?.checked);
  try {
    await downloadCsvWithAuth(
      `/api/hub/inventario-bilancio/export.xlsx?storage=${encodeURIComponent(storage)}&q=${encodeURIComponent(q)}&onlyNoPrice=${onlyNoPrice}`,
      'inventario_bilancio_g26_mb.xlsx'
    );
  } catch (err) {
    alert(err.message);
  }
});

// ==========================================
// ARCHIVIO RIMANENZE & RESI (LOTTI E PARTITE)
// ==========================================
const RR_STATO_BADGE = {
  disponibile: '<span class="badge-ok">🟢 Disponibile</span>',
  impegnato: '<span class="badge-warn">🟡 Impegnato</span>',
  riallocato: '<span class="badge-ok" style="background:rgba(59,130,246,0.18);color:#93c5fd;border-color:rgba(59,130,246,0.4)">🔵 Riallocato</span>',
  smaltito: '<span class="badge-err">⚫ Smaltito</span>'
};

let rrLastItems = [];

async function loadRimanenzeResi() {
  const tbody = $('#rr-tbody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="9">Caricamento archivio rimanenze e resi...</td></tr>';

  const q = $('#rr-search')?.value.trim() || '';
  const categoria = $('#rr-categoria')?.value || 'all';
  const stato = $('#rr-stato')?.value || 'all';
  const magazzino = $('#rr-magazzino')?.value || 'all';

  try {
    const data = await api(
      `/api/hub/rimanenze-resi?q=${encodeURIComponent(q)}&categoria=${encodeURIComponent(categoria)}&stato=${encodeURIComponent(stato)}&magazzino=${encodeURIComponent(magazzino)}`
    );
    const s = data.summary || {};
    rrLastItems = data.items || [];

    $('#rr-summary').innerHTML = `
      <div class="summary-card"><span class="k">Totale Lotti / Partite</span><span class="v">${fmtNumIt(s.totale_lotti)}</span></div>
      <div class="summary-card"><span class="k">📦 Rimanenze</span><span class="v pos">${fmtNumIt(s.rimanenze_count)} (${fmtEur(s.rimanenze_valore)})</span></div>
      <div class="summary-card"><span class="k">↩️ Resi</span><span class="v warn">${fmtNumIt(s.resi_count)} (${fmtEur(s.resi_valore)})</span></div>
      <div class="summary-card"><span class="k">🟢 Disponibili</span><span class="v pos">${fmtNumIt(s.disponibili_count)}</span></div>
      <div class="summary-card"><span class="k">🔵 Impegnati / Riallocati</span><span class="v">${fmtNumIt((s.impegnati_count || 0) + (s.riallocati_count || 0))}</span></div>
    `;

    const importBtn = $('#rr-import-3112-btn');
    if (importBtn) {
      const unimp = Number(s.unimported_rimanenze_31_12_count || 0);
      importBtn.textContent = unimp > 0 ? `🗂️ Importa Rimanenze 31/12 (${unimp})` : '🗂️ Importa Rimanenze 31/12';
    }
    const countBadge = $('#rr-count-badge');
    if (countBadge) countBadge.textContent = `${rrLastItems.length} lotti/partite visualizzati`;

    if (rrLastItems.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9">Nessun lotto o partita in archivio con questi filtri. Usa <strong>➕ Nuovo Lotto / Partita</strong>, <strong>📥 Preleva da Commesse / Inventario</strong> oppure <strong>🗂️ Importa Rimanenze 31/12</strong>.</td></tr>';
      return;
    }

    tbody.innerHTML = '';
    for (const it of rrLastItems) {
      const tr = document.createElement('tr');
      const catBadge = it.categoria === 'reso'
        ? '<span class="badge-warn">↩️ Reso</span>'
        : '<span class="badge-ok">📦 Rimanenza</span>';
      const origDest = [
        it.cliente_origine ? `Orig: <strong>${escapeHtml(it.cliente_origine)}</strong>` : '',
        it.commessa_origine ? `Comm. <code>${escapeHtml(it.commessa_origine)}</code>` : '',
        it.commessa_destinazione ? `→ Dest: <strong style="color:#93c5fd">${escapeHtml(it.commessa_destinazione)}</strong>` : ''
      ].filter(Boolean).join('<br>') || '<span class="muted-small">-</span>';
      const extraNote = [
        it.fornitore ? `Forn: ${escapeHtml(it.fornitore)}` : '',
        it.motivo_reso ? `Motivo: ${escapeHtml(it.motivo_reso)}` : '',
        it.note ? `📝 ${escapeHtml(it.note)}` : ''
      ].filter(Boolean).join(' · ');

      tr.innerHTML = `
        <td>${catBadge}</td>
        <td>
          <strong><code>${escapeHtml(it.codice_lotto)}</code></strong>
          ${it.partita ? `<div class="muted-small">Partita: ${escapeHtml(it.partita)}</div>` : ''}
        </td>
        <td>
          <strong>${escapeHtml(it.descrizione)}</strong>
          ${extraNote ? `<div class="muted-small" style="margin-top:2px">${extraNote}</div>` : ''}
        </td>
        <td><strong>${Number(it.quantita || 0).toLocaleString('it-IT', { maximumFractionDigits: 2 })}</strong> <span class="muted-small">${escapeHtml(it.um || 'mq')}</span></td>
        <td class="pos"><strong>${fmtEur(it.valore_totale)}</strong>${it.valore_unitario ? `<div class="muted-small">${fmtEur(it.valore_unitario)} / ${escapeHtml(it.um || 'mq')}</div>` : ''}</td>
        <td>
          <strong>${escapeHtml(it.magazzino || '-')}</strong>
          ${it.ubicazione ? `<div class="muted-small">${escapeHtml(it.ubicazione)}</div>` : ''}
        </td>
        <td style="font-size:12px">${origDest}</td>
        <td>${RR_STATO_BADGE[it.stato] || escapeHtml(it.stato)}</td>
        <td style="white-space:nowrap">
          <button class="btn-primary btn-rr-move" type="button" style="padding:4px 8px;font-size:12px" title="Sposta lotto / partita (anche parziale)">🔀 Sposta</button>
          <button class="btn-ghost btn-rr-hist" type="button" title="Storico spostamenti (${(it.movimenti || []).length})">📜</button>
          <button class="btn-ghost btn-rr-edit" type="button" title="Modifica lotto / partita">✏️</button>
          <button class="btn-ghost btn-rr-del" type="button" title="Elimina dall'archivio">🗑️</button>
        </td>
      `;

      tr.querySelector('.btn-rr-move')?.addEventListener('click', () => {
        $('#rr-move-id').value = it.id;
        $('#rr-move-title').textContent = `🔀 Sposta: ${it.codice_lotto}`;
        $('#rr-move-subtitle').textContent = `${it.descrizione} — Disponibile: ${it.quantita} ${it.um || 'mq'} (${it.magazzino || '-'}${it.ubicazione ? ' / ' + it.ubicazione : ''})`;
        $('#rr-move-cat').value = it.categoria || 'rimanenza';
        $('#rr-move-stato').value = it.stato || 'disponibile';
        $('#rr-move-qty').value = it.quantita;
        $('#rr-move-qty').max = it.quantita;
        $('#rr-move-partita').value = it.partita || '';
        $('#rr-move-mag').value = ['G26', 'MB', 'Area Resi', 'Sede', 'Altro'].includes(it.magazzino) ? it.magazzino : 'G26';
        $('#rr-move-ubi').value = it.ubicazione || '';
        $('#rr-move-commessa').value = it.commessa_destinazione || '';
        $('#rr-move-nota').value = '';
        $('#rr-move-modal').classList.remove('hidden');
      });

      tr.querySelector('.btn-rr-hist')?.addEventListener('click', () => {
        $('#rr-history-title').textContent = `📜 Storico Spostamenti — ${it.codice_lotto}`;
        const body = $('#rr-history-body');
        const movs = it.movimenti || [];
        if (movs.length === 0) {
          body.innerHTML = '<div class="muted-small">Nessun movimento registrato.</div>';
        } else {
          body.innerHTML = movs.map(m => `
            <div class="card" style="padding:10px">
              <div style="display:flex;justify-content:space-between;gap:8px">
                <strong>${escapeHtml(m.azione || 'MOVIMENTO')} (${m.quantita} ${escapeHtml(m.um || it.um || '')})</strong>
                <span class="muted-small">${formatDateIt(m.data)} · ${escapeHtml(m.autore || '')}</span>
              </div>
              <div class="muted-small" style="margin-top:4px">Da: <strong>${escapeHtml(m.da || '-')}</strong> → A: <strong>${escapeHtml(m.a || '-')}</strong></div>
              ${m.nota ? `<div class="muted-small" style="margin-top:2px">📝 ${escapeHtml(m.nota)}</div>` : ''}
            </div>
          `).join('');
        }
        $('#rr-history-modal').classList.remove('hidden');
      });

      tr.querySelector('.btn-rr-edit')?.addEventListener('click', () => {
        $('#rr-edit-title').textContent = `✏️ Modifica Lotto: ${it.codice_lotto}`;
        $('#rr-edit-id').value = it.id;
        $('#rr-edit-categoria').value = it.categoria || 'rimanenza';
        $('#rr-edit-stato').value = it.stato || 'disponibile';
        $('#rr-edit-codice').value = it.codice_lotto || '';
        $('#rr-edit-partita').value = it.partita || '';
        $('#rr-edit-desc').value = it.descrizione || '';
        $('#rr-edit-qty').value = it.quantita ?? 1;
        $('#rr-edit-um').value = it.um || 'mq';
        $('#rr-edit-price').value = it.valore_unitario ?? 0;
        $('#rr-edit-mag').value = ['G26', 'MB', 'Area Resi', 'Sede', 'Altro'].includes(it.magazzino) ? it.magazzino : 'G26';
        $('#rr-edit-ubi').value = it.ubicazione || '';
        $('#rr-edit-cliente').value = it.cliente_origine || '';
        $('#rr-edit-commessa-orig').value = it.commessa_origine || '';
        $('#rr-edit-fornitore').value = it.fornitore || '';
        $('#rr-edit-motivo').value = it.motivo_reso || '';
        $('#rr-edit-note').value = it.note || '';
        $('#rr-edit-modal').classList.remove('hidden');
      });

      tr.querySelector('.btn-rr-del')?.addEventListener('click', async () => {
        if (!confirm(`Eliminare "${it.codice_lotto} — ${it.descrizione}" dall'archivio?`)) return;
        try {
          await api(`/api/hub/rimanenze-resi/${encodeURIComponent(it.id)}`, { method: 'DELETE' });
          await loadRimanenzeResi();
        } catch (err) {
          alert(err.message);
        }
      });

      tbody.appendChild(tr);
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="err">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#rr-new-btn')?.addEventListener('click', () => {
  $('#rr-edit-title').textContent = '➕ Nuovo Lotto / Partita';
  $('#rr-edit-id').value = '';
  $('#rr-edit-categoria').value = 'rimanenza';
  $('#rr-edit-stato').value = 'disponibile';
  $('#rr-edit-codice').value = '';
  $('#rr-edit-partita').value = '';
  $('#rr-edit-desc').value = '';
  $('#rr-edit-qty').value = '1';
  $('#rr-edit-um').value = 'mq';
  $('#rr-edit-price').value = '0';
  $('#rr-edit-mag').value = 'G26';
  $('#rr-edit-ubi').value = '';
  $('#rr-edit-cliente').value = '';
  $('#rr-edit-commessa-orig').value = '';
  $('#rr-edit-fornitore').value = '';
  $('#rr-edit-motivo').value = '';
  $('#rr-edit-note').value = '';
  $('#rr-edit-modal').classList.remove('hidden');
});

$('#rr-edit-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#rr-edit-id').value.trim();
  const payload = {
    categoria: $('#rr-edit-categoria').value,
    stato: $('#rr-edit-stato').value,
    codice_lotto: $('#rr-edit-codice').value.trim(),
    partita: $('#rr-edit-partita').value.trim(),
    descrizione: $('#rr-edit-desc').value.trim(),
    quantita: Number($('#rr-edit-qty').value),
    um: $('#rr-edit-um').value.trim() || 'mq',
    valore_unitario: Number($('#rr-edit-price').value) || 0,
    magazzino: $('#rr-edit-mag').value,
    ubicazione: $('#rr-edit-ubi').value.trim(),
    cliente_origine: $('#rr-edit-cliente').value.trim(),
    commessa_origine: $('#rr-edit-commessa-orig').value.trim(),
    fornitore: $('#rr-edit-fornitore').value.trim(),
    motivo_reso: $('#rr-edit-motivo').value.trim(),
    note: $('#rr-edit-note').value.trim()
  };
  try {
    if (id) {
      await api(`/api/hub/rimanenze-resi/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
    } else {
      await api('/api/hub/rimanenze-resi', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
    $('#rr-edit-modal').classList.add('hidden');
    await loadRimanenzeResi();
  } catch (err) {
    alert(err.message);
  }
});

$('#rr-move-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('#rr-move-id').value.trim();
  if (!id) return;
  try {
    await api(`/api/hub/rimanenze-resi/${encodeURIComponent(id)}/move`, {
      method: 'POST',
      body: JSON.stringify({
        categoria_dest: $('#rr-move-cat').value,
        stato_dest: $('#rr-move-stato').value,
        quantita_spostata: Number($('#rr-move-qty').value),
        partita_dest: $('#rr-move-partita').value.trim(),
        magazzino_dest: $('#rr-move-mag').value,
        ubicazione_dest: $('#rr-move-ubi').value.trim(),
        commessa_destinazione: $('#rr-move-commessa').value.trim(),
        nota: $('#rr-move-nota').value.trim()
      })
    });
    $('#rr-move-modal').classList.add('hidden');
    await loadRimanenzeResi();
  } catch (err) {
    alert(err.message);
  }
});

async function loadRrSources() {
  const tbody = $('#rr-source-tbody');
  if (!tbody) return;
  const q = $('#rr-source-search')?.value.trim() || '';
  tbody.innerHTML = '<tr><td colspan="5">Ricerca in corso...</td></tr>';
  try {
    const data = await api(`/api/hub/rimanenze-resi/sources?q=${encodeURIComponent(q)}&limit=40`);
    const items = data.items || [];
    if (items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5">Nessuna commessa, rimanenza 31/12 o articolo trovato.</td></tr>';
      return;
    }
    tbody.innerHTML = '';
    for (const src of items) {
      const tr = document.createElement('tr');
      const badge = src.source_type === 'rimanenze_31_12'
        ? '<span class="badge-warn">Rimanenza 31/12</span>'
        : src.source_type === 'inventario'
          ? '<span class="badge-ok">Inventario</span>'
          : '<span class="badge-ok" style="background:rgba(59,130,246,0.18);color:#93c5fd">Commessa</span>';
      tr.innerHTML = `
        <td>${badge}</td>
        <td><code>${escapeHtml(src.codice_lotto)}</code></td>
        <td><strong>${escapeHtml(src.descrizione)}</strong>${src.already_in_archivio ? ' <span class="muted-small">(già importato)</span>' : ''}</td>
        <td>${Number(src.quantita || 0).toLocaleString('it-IT', { maximumFractionDigits: 2 })} ${escapeHtml(src.um || '')}</td>
        <td style="white-space:nowrap">
          <button class="btn-ghost btn-src-rim" type="button" style="padding:4px 8px;font-size:12px">📦 In Rimanenze</button>
          <button class="btn-ghost btn-src-reso" type="button" style="padding:4px 8px;font-size:12px">↩️ In Resi</button>
        </td>
      `;
      const addSource = async (cat) => {
        try {
          await api('/api/hub/rimanenze-resi', {
            method: 'POST',
            body: JSON.stringify({
              categoria: cat,
              stato: 'disponibile',
              codice_lotto: src.codice_lotto,
              partita: src.partita,
              descrizione: src.descrizione,
              cliente_origine: src.cliente_origine,
              commessa_origine: src.commessa_origine,
              commessa_origine_id: src.source_id,
              magazzino: cat === 'reso' ? 'Area Resi' : (src.magazzino || 'G26'),
              quantita: src.quantita || 1,
              um: src.um || 'mq',
              valore_unitario: src.valore_unitario || 0,
              fornitore: src.fornitore || '',
              note: src.note || '',
              source_type: src.source_type
            })
          });
          $('#rr-source-modal').classList.add('hidden');
          await loadRimanenzeResi();
        } catch (err) {
          alert(err.message);
        }
      };
      tr.querySelector('.btn-src-rim')?.addEventListener('click', () => addSource('rimanenza'));
      tr.querySelector('.btn-src-reso')?.addEventListener('click', () => addSource('reso'));
      tbody.appendChild(tr);
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="err">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#rr-pick-source-btn')?.addEventListener('click', () => {
  $('#rr-source-modal').classList.remove('hidden');
  loadRrSources();
});
$('#rr-source-search-btn')?.addEventListener('click', loadRrSources);
let rrSrcTimer = null;
$('#rr-source-search')?.addEventListener('input', () => {
  clearTimeout(rrSrcTimer);
  rrSrcTimer = setTimeout(loadRrSources, 300);
});

$('#rr-import-3112-btn')?.addEventListener('click', async () => {
  try {
    const out = await api('/api/hub/rimanenze-resi/import-3112', { method: 'POST', body: JSON.stringify({}) });
    alert(`Importazione completata: ${out.imported} nuove rimanenze 31/12 importate (${out.skipped} già presenti).`);
    await loadRimanenzeResi();
  } catch (err) {
    alert(err.message);
  }
});

$('#rr-refresh')?.addEventListener('click', loadRimanenzeResi);
$('#rr-categoria')?.addEventListener('change', loadRimanenzeResi);
$('#rr-stato')?.addEventListener('change', loadRimanenzeResi);
$('#rr-magazzino')?.addEventListener('change', loadRimanenzeResi);
let rrTimer = null;
$('#rr-search')?.addEventListener('input', () => {
  clearTimeout(rrTimer);
  rrTimer = setTimeout(loadRimanenzeResi, 300);
});

$('#rr-export-csv')?.addEventListener('click', async () => {
  const q = $('#rr-search')?.value.trim() || '';
  const categoria = $('#rr-categoria')?.value || 'all';
  const stato = $('#rr-stato')?.value || 'all';
  const magazzino = $('#rr-magazzino')?.value || 'all';
  try {
    await downloadCsvWithAuth(
      `/api/hub/rimanenze-resi/export.csv?q=${encodeURIComponent(q)}&categoria=${encodeURIComponent(categoria)}&stato=${encodeURIComponent(stato)}&magazzino=${encodeURIComponent(magazzino)}`,
      'archivio_rimanenze_resi.csv'
    );
  } catch (err) {
    alert(err.message);
  }
});

$('#rr-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#rr-search')?.value.trim() || '';
  const categoria = $('#rr-categoria')?.value || 'all';
  const stato = $('#rr-stato')?.value || 'all';
  const magazzino = $('#rr-magazzino')?.value || 'all';
  try {
    await downloadCsvWithAuth(
      `/api/hub/rimanenze-resi/export.xlsx?q=${encodeURIComponent(q)}&categoria=${encodeURIComponent(categoria)}&stato=${encodeURIComponent(stato)}&magazzino=${encodeURIComponent(magazzino)}`,
      'archivio_rimanenze_resi.xlsx'
    );
  } catch (err) {
    alert(err.message);
  }
});

// =========================================================
// MAGAZZINO & LISTINI (GIOBBY + CONCILIAZIONE + FOGLI BLU)
// =========================================================
const ML_STATE_BADGE = {
  DA_AGGIORNARE: '<span class="badge-err">🔴 Da aggiornare</span>',
  ALLINEATO: '<span class="badge-ok">🟢 Allineato</span>',
  SOLO_GIOBBY: '<span class="muted-small">Solo Giobby</span>',
  SENZA_PREZZO: '<span class="badge-warn">⚪ Senza prezzo</span>'
};

function setMlDisplayMode(mode) {
  const isGrid = mode === 'grid';
  const isAliases = mode === 'ddt-aliases';
  $('#ml-mode-grid')?.classList.toggle('active', isGrid);
  $('#ml-mode-table')?.classList.toggle('active', mode === 'table');
  $('#ml-mode-ddt-aliases')?.classList.toggle('active', isAliases);
  $('#ml-grid-wrap')?.classList.toggle('hidden', !isGrid);
  $('#ml-table-wrap')?.classList.toggle('hidden', isGrid || isAliases);
  $('#ml-ddt-aliases-wrap')?.classList.toggle('hidden', !isAliases);
  if (isAliases) loadDdtAliasesPanel();
}

async function loadDdtAliasesPanel() {
  const wrap = $('#ml-ddt-aliases-wrap');
  if (!wrap) return;
  wrap.innerHTML = '<div class="muted-small" style="padding:12px">Caricamento righe DDT non codificate (solo commesse e cantieri attivi)...</div>';
  try {
    const data = await api('/api/hub/ddt-aliases');
    const dl = $('#ml-catalog-datalist');
    const catalogByCode = new Map();
    if (dl && Array.isArray(mlCache)) {
      dl.innerHTML = mlCache.map(it => {
        const c = String(it.codice || '').trim();
        const p = it.prezzo_conciliato > 0 ? it.prezzo_conciliato : it.prezzo_giobby;
        if (c) catalogByCode.set(c.toLowerCase(), { code: c, desc: it.descrizione || '', price: Number(p) || 0 });
        return `<option value="${escapeHtml(c)}">${escapeHtml(it.descrizione || '')}${p > 0 ? ` (€ ${Number(p).toFixed(2)})` : ''}</option>`;
      }).join('');
    }
    const unmapped = data.unmapped || [];
    const aliases = data.aliases || [];
    wrap.innerHTML = `
      <div style="margin-bottom:16px">
        <div class="muted-small" style="margin-bottom:8px">
          Righe DDT <strong>Non in listino</strong> presenti su <strong>commesse/cantieri attivi</strong> (${unmapped.length}). Associando un codice di catalogo o un prezzo, verrà riutilizzato automaticamente su tutti i DDT futuri con la stessa descrizione.
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Codice DDT</th>
                <th>Descrizione DDT</th>
                <th>Commesse / DDT</th>
                <th>Q.tà</th>
                <th>Associa a codice catalogo</th>
                <th>Prezzo €</th>
                <th>Azione</th>
              </tr>
            </thead>
            <tbody>
              ${unmapped.length === 0 ? '<tr><td colspan="7" class="muted-small">Nessuna riga DDT non in listino sulle commesse attive.</td></tr>' : unmapped.map((r, i) => `
                <tr data-alias-idx="${i}">
                  <td class="mono">${escapeHtml(r.raw_code || '-')}</td>
                  <td>${escapeHtml(r.raw_description || '-')}</td>
                  <td class="muted-small">${escapeHtml(r.commesse.slice(0, 4).join(', '))}${r.commesse.length > 4 ? ` +${r.commesse.length - 4}` : ''}<br>${escapeHtml(r.ddt_numbers.slice(0, 2).join(', '))}</td>
                  <td>${r.total_qty} ${escapeHtml(r.uom || '')}</td>
                  <td><input class="inline-input ddt-alias-target" list="ml-catalog-datalist" placeholder="Codice catalogo..." style="width:170px" /></td>
                  <td><input class="inline-input ddt-alias-price" type="number" step="0.01" min="0" placeholder="0.00" style="width:90px" /></td>
                  <td><button class="btn-primary btn-save-ddt-alias" type="button" style="padding:4px 10px">💾 Associa</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
      <div>
        <h4 style="margin:8px 0">Alias salvati (${aliases.length})</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Codice / Descrizione DDT</th><th>Associato a</th><th>Prezzo €</th><th>Aggiornato</th><th></th></tr></thead>
            <tbody>
              ${aliases.length === 0 ? '<tr><td colspan="5" class="muted-small">Nessun alias salvato.</td></tr>' : aliases.map(a => `
                <tr>
                  <td><span class="mono">${escapeHtml(a.raw_code || '-')}</span> · ${escapeHtml(a.raw_description || '-')}</td>
                  <td><span class="mono">${escapeHtml(a.target_code || '-')}</span> ${escapeHtml(a.target_description || '')}</td>
                  <td>${a.unit_price != null ? `€ ${Number(a.unit_price).toFixed(2)}` : 'da listino'}</td>
                  <td class="muted-small">${escapeHtml(a.updated_by || '')}</td>
                  <td><button class="btn-ghost btn-del-ddt-alias" data-alias-key="${escapeHtml(a.key)}" type="button" title="Elimina alias">🗑️</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
    wrap.querySelectorAll('.ddt-alias-target').forEach(inp => {
      inp.addEventListener('change', () => {
        const hit = catalogByCode.get(inp.value.trim().toLowerCase());
        const priceInp = inp.closest('tr')?.querySelector('.ddt-alias-price');
        if (hit && hit.price > 0 && priceInp && !priceInp.value) {
          priceInp.value = hit.price.toFixed(2);
        }
      });
    });
    wrap.querySelectorAll('.btn-save-ddt-alias').forEach(btn => {
      btn.addEventListener('click', async () => {
        const tr = btn.closest('tr');
        const idx = Number(tr?.dataset.aliasIdx);
        const item = unmapped[idx];
        if (!item) return;
        const targetCode = tr.querySelector('.ddt-alias-target')?.value.trim() || '';
        const hit = catalogByCode.get(targetCode.toLowerCase());
        const priceVal = tr.querySelector('.ddt-alias-price')?.value;
        btn.disabled = true;
        try {
          await api('/api/hub/ddt-aliases', {
            method: 'POST',
            body: JSON.stringify({
              key: item.key,
              raw_code: item.raw_code,
              raw_description: item.raw_description,
              target_code: hit ? hit.code : targetCode,
              target_description: hit ? hit.desc : '',
              unit_price: priceVal !== '' ? Number(priceVal) : (hit?.price || null)
            })
          });
          await loadDdtAliasesPanel();
        } catch (err) {
          alert(err.message);
          btn.disabled = false;
        }
      });
    });
    wrap.querySelectorAll('.btn-del-ddt-alias').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.aliasKey;
        if (!key) return;
        btn.disabled = true;
        try {
          await api(`/api/hub/ddt-aliases/${encodeURIComponent(key)}`, { method: 'DELETE' });
          await loadDdtAliasesPanel();
        } catch (err) {
          alert(err.message);
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    wrap.innerHTML = `<div class="muted-small" style="padding:12px;color:var(--warn)">Errore: ${escapeHtml(err.message)}</div>`;
  }
}

function renderMagazzinoCard(it, pricelistMode = 'acquisto') {
  const isMarkup = pricelistMode === 'posatori' || pricelistMode === 'privati';
  const markup = pricelistMode === 'posatori' ? 1.30 : 1.60;
  const label = pricelistMode === 'posatori' ? 'Posatori (+30%)' : 'Privati (+60%)';
  const basePrice = it.prezzo_conciliato > 0 ? it.prezzo_conciliato : it.prezzo_giobby;
  const listPrice = basePrice > 0 ? Math.round(basePrice * markup * 100) / 100 : 0;
  const margin = basePrice > 0 ? Math.round((listPrice - basePrice) * 100) / 100 : 0;

  const diffHtml = it.prezzo_conciliato > 0 && it.prezzo_giobby > 0
    ? `<span class="${Math.abs(it.diff_prezzo_pct) >= 1 ? (it.diff_prezzo > 0 ? 'neg' : 'pos') : ''}">${it.diff_prezzo >= 0 ? '+' : ''}${fmtEur(it.diff_prezzo)} (${it.diff_prezzo_pct >= 0 ? '+' : ''}${it.diff_prezzo_pct}%)</span>`
    : '<span class="muted-small">-</span>';
  const kpisHtml = isMarkup
    ? `
      <div>
        <div class="billing-kpi-label">Prezzo Acquisto</div>
        <div class="billing-kpi-val">${basePrice > 0 ? fmtEur(basePrice) : '-'}</div>
      </div>
      <div>
        <div class="billing-kpi-label">${label}</div>
        <div class="billing-kpi-val pos">${listPrice > 0 ? fmtEur(listPrice) : '-'}</div>
      </div>
      <div>
        <div class="billing-kpi-label">Margine</div>
        <div class="billing-kpi-val">${margin > 0 ? fmtEur(margin) : '-'}</div>
      </div>
    `
    : `
      <div>
        <div class="billing-kpi-label">Prezzo Giobby</div>
        <div class="billing-kpi-val">${it.prezzo_giobby > 0 ? fmtEur(it.prezzo_giobby) : '-'}</div>
      </div>
      <div>
        <div class="billing-kpi-label">Conciliato</div>
        <div class="billing-kpi-val">${it.prezzo_conciliato > 0 ? fmtEur(it.prezzo_conciliato) : '-'}</div>
      </div>
      <div>
        <div class="billing-kpi-label">Scostamento</div>
        <div class="billing-kpi-val">${diffHtml}</div>
      </div>
    `;

  const card = document.createElement('div');
  card.className = 'billing-card';
  card.innerHTML = `
    <div class="billing-card-head">
      <div>
        <div class="billing-card-client">${escapeHtml(it.descrizione)}</div>
        <div class="billing-card-meta"><code>${escapeHtml(it.codice || '-')}</code> · ${escapeHtml(it.categoria || 'N/D')} · ${escapeHtml(it.fornitore || 'N/D')}</div>
      </div>
      <div>${ML_STATE_BADGE[it.stato_prezzo] || escapeHtml(it.stato_prezzo)}</div>
    </div>
    <div class="billing-kpis">${kpisHtml}</div>
    <div class="billing-steps">
      <div class="billing-step">
        <div class="billing-step-title">Giacenza Giobby (${escapeHtml(it.magazzini || '-')})</div>
        <div><strong>${it.giacenza_giobby}</strong> ${escapeHtml(it.um)}</div>
      </div>
      <div class="billing-step">
        <div class="billing-step-title">Valore Stimato G26</div>
        <div><strong>${fmtEur(it.valore_stimato)}</strong></div>
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end">
      <button class="btn-ghost btn-ml-concilia" type="button" style="font-size:12px;padding:4px 10px">✏️ Concilia Prezzo</button>
    </div>
  `;
  card.querySelector('.btn-ml-concilia')?.addEventListener('click', () => openMlConciliaModal(it));
  return card;
}

function openMlConciliaModal(it) {
  const modal = $('#ml-concilia-modal');
  if (!modal) return;
  $('#ml-conc-title').textContent = `Concilia: ${it.codice ? it.codice + ' — ' : ''}${it.descrizione}`;
  $('#ml-conc-code').value = it.codice || '';
  $('#ml-conc-desc').value = it.descrizione || '';
  const mags = String(it.magazzini || '').split(',').map(s => s.trim()).filter(Boolean);
  const infoEl = $('#ml-conc-warehouses-info');
  if (infoEl) {
    infoEl.innerHTML = mags.length > 0
      ? `Presente in magazzino: <strong>${escapeHtml(mags.join(', '))}</strong>${mags.length > 1 ? ' (il prezzo si applica al codice prodotto su tutti i magazzini elencati)' : ''}`
      : 'Magazzino non rilevato su Giobby';
  }
  const stSel = $('#ml-conc-storage');
  if (stSel) {
    stSel.value = mags.length === 1 ? mags[0] : (mags.includes('G26') ? 'G26' : (mags[0] || ''));
  }
  $('#ml-conc-buy').value = it.prezzo_conciliato > 0 ? it.prezzo_conciliato : (it.prezzo_giobby > 0 ? it.prezzo_giobby : '');
  $('#ml-conc-sell').value = it.prezzo_vendita > 0 ? it.prezzo_vendita : '';
  $('#ml-conc-note').value = '';
  modal.classList.remove('hidden');
}

function populateMlSelect(selId, items, defaultLabel, currentVal) {
  const sel = $(selId);
  if (!sel || !Array.isArray(items)) return;
  sel.innerHTML = `<option value="">${defaultLabel}</option>` +
    items.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
  if (currentVal && items.includes(currentVal)) sel.value = currentVal;
}

async function loadMagazzinoListini() {
  const q = $('#ml-search')?.value.trim() || '';
  const filter = $('#ml-filter')?.value || 'all';
  const category = $('#ml-category')?.value || '';
  const supplier = $('#ml-supplier')?.value || '';
  const pricelistMode = $('#ml-pricelist-mode')?.value || 'acquisto';
  const isMarkup = pricelistMode === 'posatori' || pricelistMode === 'privati';
  const markup = pricelistMode === 'posatori' ? 1.30 : 1.60;
  const listLabel = pricelistMode === 'posatori' ? 'Prezzo Posatori (+30%)' : 'Prezzo Privati (+60%)';

  const thead = $('#ml-thead');
  const tbody = $('#ml-tbody');
  const grid = $('#ml-grid-wrap');
  if (!tbody) return;

  if (thead) {
    thead.innerHTML = isMarkup
      ? `<tr><th>Codice</th><th>Prodotto</th><th>Categoria / Fornitore</th><th>Magazzino</th><th>Giacenza Giobby</th><th>Prezzo Acquisto</th><th>${listLabel}</th><th>Margine</th><th>Valore Acquisto</th><th>Stato</th><th></th></tr>`
      : '<tr><th>Codice</th><th>Prodotto</th><th>Categoria / Fornitore</th><th>Magazzino</th><th>Giacenza Giobby</th><th>Prezzo Giobby</th><th>Prezzo Conciliato</th><th>Scostamento</th><th>Valore Stimato</th><th>Stato</th><th></th></tr>';
  }

  const storage = $('#ml-storage')?.value || 'G26,CCIW';
  tbody.innerHTML = '<tr><td colspan="11">Caricamento magazzini G26 / CCIW e listini in corso...</td></tr>';
  if (grid) grid.innerHTML = '<div class="muted-small">Caricamento magazzini G26 / CCIW e listini in corso...</div>';
  try {
    const data = await api(`/api/hub/magazzino-listini?q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter)}&category=${encodeURIComponent(category)}&supplier=${encodeURIComponent(supplier)}&storage=${encodeURIComponent(storage)}&limit=500`);
    populateMlSelect('#ml-category', data.categories, 'Tutte le categorie', category);
    populateMlSelect('#ml-supplier', data.suppliers, 'Tutti i fornitori', supplier);
    const s = data.summary || {};
    $('#ml-summary').innerHTML = `
      <div class="summary-card"><span>Prodotti G26</span><strong>${s.totale_prodotti || 0}</strong></div>
      <div class="summary-card"><span>Con Giacenza &gt; 0</span><strong>${s.con_giacenza || 0}</strong></div>
      <div class="summary-card"><span>Prezzi da Aggiornare</span><strong class="neg">${s.da_aggiornare_prezzo || 0}</strong></div>
      <div class="summary-card"><span>Prezzi Allineati</span><strong class="pos">${s.allineati || 0}</strong></div>
      <div class="summary-card"><span>Senza Prezzo</span><strong class="${s.senza_prezzo > 0 ? 'neg' : ''}">${s.senza_prezzo || 0}</strong></div>
      <div class="summary-card"><span>Valore Magazzino G26</span><strong>${fmtEur(s.valore_totale_eur)}</strong></div>
    `;
    const items = data.items || [];
    if (items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="11">Nessun prodotto trovato per i filtri selezionati.</td></tr>';
      if (grid) grid.innerHTML = '<div class="muted-small">Nessun prodotto trovato per i filtri selezionati.</div>';
      return;
    }
    tbody.innerHTML = '';
    const fmtUnitMl = (v) => {
      const n = Number(v) || 0;
      if (n <= 0) return '-';
      return n < 1 ? `€ ${n.toFixed(4).replace('.', ',')}` : fmtEur(n);
    };
    if (grid) grid.innerHTML = '';
    for (const it of items) {
      const tr = document.createElement('tr');
      const prodUrl = it.codice ? `https://app.giobby.com/Giobby00554/company/Material.xhtml?id=${encodeURIComponent(String(it.codice).trim())}` : '';
      const codeHtml = prodUrl
        ? `<a href="${escapeHtml(prodUrl)}" target="_blank" rel="noopener" title="Apri scheda prodotto su Giobby" style="color:inherit;text-decoration:underline dotted"><code>${escapeHtml(it.codice)}</code> ↗</a>`
        : `<code>${escapeHtml(it.codice || '-')}</code>`;
      if (isMarkup) {
        const basePrice = it.prezzo_conciliato > 0 ? it.prezzo_conciliato : it.prezzo_giobby;
        const listPrice = basePrice > 0 ? Math.round(basePrice * markup * 100) / 100 : 0;
        const margin = basePrice > 0 ? Math.round((listPrice - basePrice) * 100) / 100 : 0;
        tr.innerHTML = `
          <td>${codeHtml}</td>
          <td><strong>${escapeHtml(it.descrizione)}</strong></td>
          <td><span class="muted-small">${escapeHtml(it.categoria || '-')} · ${escapeHtml(it.fornitore || '-')}</span></td>
          <td>${escapeHtml(it.magazzini || '-')}</td>
          <td><strong>${it.giacenza_giobby}</strong> ${escapeHtml(it.um)}</td>
          <td>${basePrice > 0 ? fmtUnitMl(basePrice) : '-'}</td>
          <td class="pos"><strong>${listPrice > 0 ? fmtEur(listPrice) : '-'}</strong></td>
          <td>${margin > 0 ? fmtEur(margin) : '-'}</td>
          <td>${fmtEur(it.valore_stimato)}</td>
          <td>${ML_STATE_BADGE[it.stato_prezzo] || escapeHtml(it.stato_prezzo)}</td>
          <td><button class="btn-ghost btn-ml-concilia" type="button" style="font-size:12px;padding:4px 8px">✏️</button></td>
        `;
      } else {
        const diffTxt = it.prezzo_conciliato > 0 && it.prezzo_giobby > 0
          ? `${it.diff_prezzo >= 0 ? '+' : ''}${fmtEur(it.diff_prezzo)} (${it.diff_prezzo_pct >= 0 ? '+' : ''}${it.diff_prezzo_pct}%)`
          : '-';
        tr.innerHTML = `
          <td>${codeHtml}</td>
          <td><strong>${escapeHtml(it.descrizione)}</strong></td>
          <td><span class="muted-small">${escapeHtml(it.categoria || '-')} · ${escapeHtml(it.fornitore || '-')}</span></td>
          <td>${escapeHtml(it.magazzini || '-')}</td>
          <td><strong>${it.giacenza_giobby}</strong> ${escapeHtml(it.um)}</td>
          <td>${it.prezzo_giobby > 0 ? fmtUnitMl(it.prezzo_giobby) : '-'}</td>
          <td>${it.prezzo_conciliato > 0 ? fmtUnitMl(it.prezzo_conciliato) : '-'}</td>
          <td class="${Math.abs(it.diff_prezzo_pct) >= 1 ? (it.diff_prezzo > 0 ? 'neg' : 'pos') : ''}">${diffTxt}</td>
          <td>${fmtEur(it.valore_stimato)}</td>
          <td>${ML_STATE_BADGE[it.stato_prezzo] || escapeHtml(it.stato_prezzo)}</td>
          <td><button class="btn-ghost btn-ml-concilia" type="button" style="font-size:12px;padding:4px 8px">✏️</button></td>
        `;
      }
      tr.querySelector('.btn-ml-concilia')?.addEventListener('click', () => openMlConciliaModal(it));
      tbody.appendChild(tr);
      if (grid) grid.appendChild(renderMagazzinoCard(it, pricelistMode));
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="11" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
    if (grid) grid.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

$('#ml-mode-grid')?.addEventListener('click', () => setMlDisplayMode('grid'));
$('#ml-mode-table')?.addEventListener('click', () => setMlDisplayMode('table'));
$('#ml-mode-ddt-aliases')?.addEventListener('click', () => setMlDisplayMode('ddt-aliases'));
$('#ml-refresh-btn')?.addEventListener('click', loadMagazzinoListini);
$('#ml-sync-cloud-btn')?.addEventListener('click', async () => {
  const btn = $('#ml-sync-cloud-btn');
  if (!btn) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ Pubblicazione...';
  try {
    const res = await api('/api/hub/magazzino-listini/sync-cloud', { method: 'POST', body: '{}' });
    alert(`Listino Unico pubblicato su Supabase! (${res.count || 0} articoli)`);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});
$('#ml-sync-giobby-btn')?.addEventListener('click', async () => {
  if (!confirm('Vuoi applicare su Giobby tutti i prezzi conciliati marcati "Da aggiornare"?')) return;
  const btn = $('#ml-sync-giobby-btn');
  if (!btn) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ Aggiornamento Giobby...';
  try {
    const res = await api('/api/hub/magazzino-listini/sync-giobby', {
      method: 'POST',
      body: JSON.stringify({ onlyDaAggiornare: true })
    });
    alert(`Aggiornamento Giobby completato!\nAggiornati: ${res.updated || 0} / ${res.total || 0}${res.failed ? `\nErrori: ${res.failed}` : ''}`);
    await loadMagazzinoListini();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});
$('#ml-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#ml-search')?.value.trim() || '';
  const filter = $('#ml-filter')?.value || 'all';
  const category = $('#ml-category')?.value || '';
  const supplier = $('#ml-supplier')?.value || '';
  const storage = $('#ml-storage')?.value || 'G26,CCIW';
  const pricelist = $('#ml-pricelist-mode')?.value || 'acquisto';
  try {
    await downloadCsvWithAuth(
      `/api/hub/magazzino-listini/export.xlsx?q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter)}&category=${encodeURIComponent(category)}&supplier=${encodeURIComponent(supplier)}&storage=${encodeURIComponent(storage)}&pricelist=${encodeURIComponent(pricelist)}`,
      `listino_${pricelist}_${storage.replace(',', '_')}_${new Date().toISOString().slice(0, 10)}.xlsx`
    );
  } catch (err) {
    alert(err.message);
  }
});
$('#ml-storage')?.addEventListener('change', loadMagazzinoListini);
$('#ml-pricelist-mode')?.addEventListener('change', loadMagazzinoListini);
$('#ml-filter')?.addEventListener('change', loadMagazzinoListini);
$('#ml-category')?.addEventListener('change', loadMagazzinoListini);
$('#ml-supplier')?.addEventListener('change', loadMagazzinoListini);
let mlTimer = null;
$('#ml-search')?.addEventListener('input', () => {
  clearTimeout(mlTimer);
  mlTimer = setTimeout(loadMagazzinoListini, 300);
});
$('#ml-conc-cancel')?.addEventListener('click', () => $('#ml-concilia-modal')?.classList.add('hidden'));
$('#ml-conc-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/hub/magazzino-listini/concilia', {
      method: 'POST',
      body: JSON.stringify({
        codice: $('#ml-conc-code').value,
        descrizione: $('#ml-conc-desc').value,
        purchase_price: Number($('#ml-conc-buy').value),
        sales_price: $('#ml-conc-sell').value ? Number($('#ml-conc-sell').value) : 0,
        storage: $('#ml-conc-storage')?.value || '',
        note: $('#ml-conc-note').value.trim()
      })
    });
    $('#ml-concilia-modal')?.classList.add('hidden');
    await loadMagazzinoListini();
  } catch (err) {
    alert(err.message);
  }
});

// =========================================================
// CICLO COMPLETO COMMESSA (PREVENTIVO -> PAGAMENTI)
// =========================================================
const CICLO_STATUS_BADGE = {
  ok: '<span class="badge-ok">🟢 Completo / Presente</span>',
  warn: '<span class="badge-warn">🟡 Parziale / In corso</span>',
  empty: '<span class="muted-small">⚪ Non presente</span>'
};

let _cicloOcPopoverTimer = null;
function bindCicloOcHoverPreviews(gridEl, previews = []) {
  if (!gridEl || !previews.length) return;
  let pop = document.getElementById('ciclo-oc-preview-popover');
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'ciclo-oc-preview-popover';
    pop.style.cssText = [
      'position:fixed',
      'z-index:9998',
      'display:none',
      'max-width:640px',
      'min-width:380px',
      'max-height:70vh',
      'overflow:auto',
      'background:#0f172a',
      'color:#e2e8f0',
      'border:1px solid rgba(56,189,248,0.45)',
      'border-radius:10px',
      'padding:12px 14px',
      'box-shadow:0 14px 36px rgba(0,0,0,0.6)',
      'font-size:12px',
      'pointer-events:auto'
    ].join(';');
    document.body.appendChild(pop);
    pop.addEventListener('mouseenter', () => {
      if (_cicloOcPopoverTimer) {
        clearTimeout(_cicloOcPopoverTimer);
        _cicloOcPopoverTimer = null;
      }
    });
    pop.addEventListener('mouseleave', () => {
      _cicloOcPopoverTimer = setTimeout(() => { pop.style.display = 'none'; }, 120);
    });
  }

  const hideSoon = () => {
    if (_cicloOcPopoverTimer) clearTimeout(_cicloOcPopoverTimer);
    _cicloOcPopoverTimer = setTimeout(() => { pop.style.display = 'none'; }, 140);
  };

  gridEl.querySelectorAll('.ciclo-oc-hover-trigger').forEach(el => {
    el.addEventListener('mouseenter', () => {
      if (_cicloOcPopoverTimer) {
        clearTimeout(_cicloOcPopoverTimer);
        _cicloOcPopoverTimer = null;
      }
      const p = previews[Number(el.dataset.ocPidx)];
      if (!p) return;

      const rows = Array.isArray(p.rows) ? p.rows : [];
      const rowsHtml = rows.length > 0
        ? `
          <table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:11.5px">
            <thead>
              <tr style="border-bottom:1px solid rgba(255,255,255,0.14);color:#94a3b8;text-align:left">
                <th style="padding:4px">Articolo</th>
                <th style="padding:4px;text-align:right">Q.tà</th>
                <th style="padding:4px;text-align:right">Prezzo</th>
                <th style="padding:4px;text-align:right">Totale</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map(r => `
                <tr style="border-bottom:1px solid rgba(255,255,255,0.06)">
                  <td style="padding:4px">${r.code ? `<code style="font-size:10.5px">${escapeHtml(r.code)}</code> ` : ''}${escapeHtml(r.desc || '-')}</td>
                  <td style="padding:4px;text-align:right;white-space:nowrap">${escapeHtml(String(r.qty ?? '-'))} ${escapeHtml(r.um || '')}</td>
                  <td style="padding:4px;text-align:right;white-space:nowrap">${r.price ? fmtEur(r.price) : '-'}</td>
                  <td style="padding:4px;text-align:right;white-space:nowrap">${r.total ? fmtEur(r.total) : '-'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
          ${p.total_rows > rows.length ? `<div class="muted-small" style="margin-top:4px">+ altre ${p.total_rows - rows.length} righe...</div>` : ''}
        `
        : '<div class="muted-small" style="margin-top:6px">Nessuna riga articolo disponibile su Giobby (clicca sul link per aprire il documento).</div>';

      const netStr = p.total_net ? ` · <strong>Imponibile:</strong> ${fmtEur(p.total_net)}` : '';
      pop.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px">
          <strong style="color:#38bdf8">📄 ${escapeHtml(p.doc_type || 'OC')} ${escapeHtml(p.doc_number || '-')}</strong>
          <span style="font-size:11px;color:#94a3b8">${escapeHtml(p.doc_date || '-')} ${p.status ? `· ${escapeHtml(p.status)}` : ''}</span>
        </div>
        ${p.cliente ? `<div style="font-size:11.5px"><strong>Cliente:</strong> ${escapeHtml(p.cliente)}</div>` : ''}
        ${p.reference ? `<div style="font-size:11.5px;color:#cbd5e1"><strong>Rif.:</strong> ${escapeHtml(p.reference)}</div>` : ''}
        <div style="font-size:12px;margin-top:4px"><strong>Totale Ordine:</strong> <span class="pos">${fmtEur(p.total_amount || 0)}</span>${netStr}</div>
        ${rowsHtml}
      `;

      pop.style.display = 'block';
      const rect = el.getBoundingClientRect();
      const popW = Math.min(640, pop.offsetWidth || 440);
      const popH = pop.offsetHeight || 260;
      let left = rect.left;
      if (left + popW > window.innerWidth - 12) left = Math.max(12, window.innerWidth - popW - 12);
      let top = rect.bottom + 6;
      if (top + popH > window.innerHeight - 12) top = Math.max(12, rect.top - popH - 6);
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    });
    el.addEventListener('mouseleave', hideSoon);
  });
}

async function loadCicloCommessa(queryOverride) {
  const input = $('#ciclo-search');
  if (typeof queryOverride === 'string' && input) input.value = queryOverride;
  const q = input?.value.trim() || '';
  const suggEl = $('#ciclo-suggestions');
  const headEl = $('#ciclo-header-cards');
  const gridEl = $('#ciclo-stages-grid');
  if (!gridEl) return;

  if (!q) {
    if (headEl) headEl.innerHTML = '';
    gridEl.innerHTML = '<div class="muted-small">Seleziona una commessa qui sopra o cercala per nome cliente / codice per vedere tutte le 6 fasi dal preventivo all’ultimo pagamento.</div>';
  } else {
    if (suggEl) suggEl.innerHTML = '';
    if (headEl) headEl.innerHTML = '';
    gridEl.innerHTML = '<div class="muted-small">Ricerca ciclo completo su Scheda di cantiere, Genesy, Giobby e Cantieri...</div>';
  }

  try {
    const data = await api(`/api/hub/ciclo-commessa?q=${encodeURIComponent(q)}`);
    if (data.mode === 'list') {
      const dl = $('#ciclo-search-list');
      if (dl) {
        dl.innerHTML = '';
        for (const c of (data.suggestions || [])) {
          const opt = document.createElement('option');
          opt.value = c.code && c.cliente ? `${c.code} - ${c.cliente}` : (c.code || c.cliente || '');
          dl.appendChild(opt);
        }
      }
      if (suggEl) {
        suggEl.innerHTML = '';
        for (const c of (data.suggestions || []).slice(0, 12)) {
          const card = document.createElement('div');
          card.className = 'summary-card';
          card.style.cursor = 'pointer';
          card.innerHTML = `
            <span><code>${escapeHtml(c.code)}</code> · ${escapeHtml(c.stato || '')}</span>
            <strong>${escapeHtml(c.cliente)}</strong>
            <span class="muted-small">Vendita ${fmtEur(c.totale_vendita)} · FTV ${fmtEur(c.fatturato_ftv)}</span>
          `;
          card.addEventListener('click', () => loadCicloCommessa(c.code || c.cliente));
          suggEl.appendChild(card);
        }
      }
      return;
    }

    if (suggEl) suggEl.innerHTML = '';
    const h = data.header || {};
    if (input) {
      const hasCode = h.commessa && h.commessa !== '-';
      const hasClient = h.cliente && h.cliente !== '-' && h.cliente !== h.commessa;
      if (hasCode && hasClient) {
        input.value = `${h.commessa} - ${h.cliente}`;
      } else if (hasCode) {
        input.value = h.commessa;
      } else if (hasClient) {
        input.value = h.cliente;
      }
    }
    if (headEl) {
      const cxCode = String(h.commessa || '').trim();
      const hasCxCode = Boolean(cxCode && cxCode !== '-');
      headEl.innerHTML = `
        <div class="summary-card"><span>Cliente / Commessa</span><strong>${escapeHtml(h.cliente)} (<code>${escapeHtml(h.commessa)}</code>)</strong></div>
        <div class="summary-card"><span>Agente / Stato</span><strong>${escapeHtml(h.agente)} · ${escapeHtml(h.stato)}</strong></div>
        <div class="summary-card"><span>Valore Vendita</span><strong>${fmtEur(h.totale_vendita)}</strong></div>
        <div class="summary-card"><span>Fatturato / Incassato</span><strong class="pos">${fmtEur(h.fatturato_ftv)} / ${fmtEur(h.incassato)}</strong></div>
        <div class="summary-card"><span>Da Incassare</span><strong class="${h.da_incassare > 0 ? 'neg' : ''}">${fmtEur(h.da_incassare)}</strong></div>
        <div class="summary-card"><span>Margine</span><strong class="${h.margine_eur >= 0 ? 'pos' : 'neg'}">${fmtEur(h.margine_eur)} (${h.margine_pct}%)</strong></div>
        ${hasCxCode ? `<div class="summary-card" style="display:flex;flex-direction:column;justify-content:center;gap:4px">
          <button type="button" id="ciclo-open-conteggio-x" class="btn-primary" style="font-size:12px;padding:6px 10px" data-code="${escapeHtml(cxCode)}">📊 Apri Conteggio X (Excel)</button>
          <span id="ciclo-cx-status" class="muted-small" style="font-size:10.5px">Precompila con OC + tutti i DDT aggiuntivi</span>
        </div>` : ''}
      `;
      const cxBtn = headEl.querySelector('#ciclo-open-conteggio-x');
      if (cxBtn) {
        cxBtn.addEventListener('click', async () => {
          const statusEl = headEl.querySelector('#ciclo-cx-status');
          cxBtn.disabled = true;
          if (statusEl) statusEl.textContent = 'Generazione Conteggio X...';
          try {
            const res = await api(`/api/commerciale/gestione-commesse/${encodeURIComponent(cxBtn.dataset.code)}/conteggio-x/open`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ forceRefresh: true })
            });
            cxBtn.disabled = false;
            if (!res.ok) {
              if (statusEl) statusEl.innerHTML = `<span class="badge-err">${escapeHtml(res.error || 'Errore apertura Excel')}</span>`;
              return;
            }
            if (statusEl) {
              statusEl.innerHTML = `✅ ${res.launched_in_excel ? 'Aperto in Excel' : 'Pronto'} · <a href="${escapeHtml(res.download_url)}" target="_blank" rel="noopener">Scarica</a>`;
            }
          } catch (err) {
            cxBtn.disabled = false;
            if (statusEl) statusEl.innerHTML = `<span class="badge-err">${escapeHtml(err.message)}</span>`;
          }
        });
      }
    }

    gridEl.innerHTML = '';
    const ocPreviews = [];
    for (const st of (data.stages || [])) {
      const card = document.createElement('div');
      card.className = 'billing-card';
      const rowsHtml = (st.items || []).length > 0
        ? st.items.map(it => {
            let labelHtml = it.giobby_url ? fmtDocLink(it.label, it.giobby_url) : escapeHtml(it.label);
            if (it.preview) {
              const pIdx = ocPreviews.push(it.preview) - 1;
              const cleanLink = labelHtml.replace(/\s+title="[^"]*"/g, '');
              labelHtml = `<span class="ciclo-oc-hover-trigger" data-oc-pidx="${pIdx}" style="display:inline-flex;align-items:center;gap:4px;cursor:pointer">${cleanLink} <span style="font-size:10.5px;opacity:0.75">👁️</span></span>`;
            }
            const driveBtnHtml = it.drive_file
              ? ` <button type="button" class="btn-ghost ciclo-open-drive-btn" data-year="${escapeHtml(it.drive_file.year)}" data-folder="${escapeHtml(it.drive_file.folder)}" data-name="${escapeHtml(it.drive_file.name)}" style="padding:1px 6px;font-size:10.5px;margin-left:4px" title="Apri PDF originale su Drive: ${escapeHtml(it.drive_file.name)}">📄 Drive</button>`
              : '';
            const rightParts = [];
            if (it.amount) rightParts.push(`<strong>${fmtEur(it.amount)}</strong>`);
            if (it.status) {
              const stLow = String(it.status).toLowerCase();
              const stCls = stLow.includes('pagata') ? 'pos' : (stLow.includes('da pagare') || stLow.includes('da emettere') ? 'warn' : '');
              rightParts.push(`<span class="muted-small ${stCls}" style="white-space:nowrap;font-weight:600">${escapeHtml(it.status)}</span>`);
            }
            return `
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.05);font-size:12px">
                <span>${labelHtml}${it.date ? ` <span class="muted-small">(${escapeHtml(it.date)})</span>` : ''}${driveBtnHtml}</span>
                <span style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0">${rightParts.join(' ')}</span>
              </div>
            `;
          }).join('')
        : '<div class="muted-small">Nessun elemento registrato in questa fase.</div>';

      card.innerHTML = `
        <div class="billing-card-head">
          <div>
            <div class="billing-card-client">${st.step}. ${escapeHtml(st.title)}</div>
            <div class="billing-card-meta">Fonte: ${escapeHtml(st.source)}</div>
          </div>
          <div>${CICLO_STATUS_BADGE[st.status] || ''}</div>
        </div>
        <div style="font-size:12.5px;color:var(--text)">${escapeHtml(st.summary)}</div>
        <div>${rowsHtml}</div>
      `;
      gridEl.appendChild(card);
    }
    bindCicloOcHoverPreviews(gridEl, ocPreviews);
    gridEl.querySelectorAll('.ciclo-open-drive-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        openDriveFileWithAuth(btn.dataset.year, btn.dataset.folder, btn.dataset.name)
          .catch(err => alert(err.message));
      });
    });
  } catch (err) {
    gridEl.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

$('#ciclo-search-btn')?.addEventListener('click', () => loadCicloCommessa());
$('#ciclo-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#ciclo-search')?.value.trim() || '';
  try {
    await downloadCsvWithAuth(
      `/api/hub/ciclo-commessa/export.xlsx?q=${encodeURIComponent(q)}`,
      `ciclo_commessa_${new Date().toISOString().slice(0, 10)}.xlsx`
    );
  } catch (err) {
    alert(err.message);
  }
});
$('#ciclo-search')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    loadCicloCommessa();
  }
});

// =========================================================
// CRUSCOTTO OPERATIVO (DA ORDINARE, OF RITARDO, LAVORAZIONI)
// =========================================================
const REGIA_LAV_LABELS = {
  graffiatura: 'Graffiatura',
  primer: 'Primer / Fondo',
  colore_campione: 'Colorazione a campione',
  scala: 'Lavorazione scala',
  tori: 'Tori per scale',
  lamelle_scivoli: 'Lamelle / Scivoli legno',
  battiscopa_ord: 'Battiscopa da ordinare',
  battiscopa_definire: 'Battiscopa da definire',
  altro_definire: 'Altro da definire'
};

function fmtLavLabel(codeOrDesc) {
  const k = String(codeOrDesc || '').toLowerCase().trim();
  return REGIA_LAV_LABELS[k] || String(codeOrDesc || '-');
}

let copActiveMode = 'pipeline';
let copPipeStageFilter = 'all';

function setCopMode(mode) {
  copActiveMode = (mode === 'nc' || mode === 'regia') ? mode : 'pipeline';
  $('#cop-mode-pipeline')?.classList.toggle('active', copActiveMode === 'pipeline');
  $('#cop-mode-nc')?.classList.toggle('active', copActiveMode === 'nc');
  $('#cop-mode-regia')?.classList.toggle('active', copActiveMode === 'regia');
  $('#cop-pipeline-panel')?.classList.toggle('hidden', copActiveMode !== 'pipeline');
  $('#cop-nc-panel')?.classList.toggle('hidden', copActiveMode !== 'nc');
  $('#cop-regia-panel')?.classList.toggle('hidden', copActiveMode !== 'regia');
  if (copActiveMode === 'nc') {
    const iframe = $('#cop-nc-iframe');
    if (iframe && !iframe.getAttribute('src')) {
      iframe.setAttribute('src', '/nc/index.html?v=3.9&embedded=1');
    }
  } else if (copActiveMode === 'pipeline') {
    loadCopPipeline();
  } else {
    loadCruscottoOperativo();
  }
}

$('#cop-mode-pipeline')?.addEventListener('click', () => setCopMode('pipeline'));
$('#cop-mode-nc')?.addEventListener('click', () => setCopMode('nc'));
$('#cop-mode-regia')?.addEventListener('click', () => setCopMode('regia'));

async function loadCopPipeline() {
  const q = $('#cop-pipe-search')?.value.trim() || '';
  const year = $('#cop-pipe-year')?.value || '2026';
  const tbody = $('#cop-pipe-tbody');
  const sumEl = $('#cop-pipe-summary');
  if (!tbody) return;
  const openDetIds = new Set(
    Array.from(tbody.querySelectorAll('tr[id^="cop-pipe-det-"]:not(.hidden)')).map(el => el.id)
  );
  tbody.innerHTML = '<tr><td colspan="8">Caricamento ciclo magazzino...</td></tr>';
  try {
    const data = await api(`/api/hub/cruscotto-operativo?q=${encodeURIComponent(q)}&section=regia_pose&year=${encodeURIComponent(year)}&limit=1000`);
    const allRows = data.regia_pose || [];
    const activeSupplyRows = allRows.filter(r => r.pipeline_stage !== 'ripristini_senza_forniture');
    const s = data.summary || {};

    let ofDatalist = document.getElementById('cop-pipe-of-datalist');
    if (!ofDatalist) {
      ofDatalist = document.createElement('datalist');
      ofDatalist.id = 'cop-pipe-of-datalist';
      document.body.appendChild(ofDatalist);
    }
    ofDatalist.innerHTML = (data.available_ofs || []).map(o =>
      `<option value="${escapeHtml(o.doc_number)}" label="OF ${escapeHtml(o.doc_number)}${o.fornitore ? ' · ' + escapeHtml(o.fornitore) : ''}${o.reference ? ' (' + escapeHtml(o.reference) + ')' : ''}"></option>`
    ).join('');

    if (sumEl) {
      const cardStyle = (st) => copPipeStageFilter === st ? 'cursor:pointer;outline:2px solid #2563eb;' : 'cursor:pointer;';
      sumEl.innerHTML = `
        <div class="summary-card" data-pstage="all" style="${cardStyle('all')}"><div class="label">Tutte Attive</div><div class="value">${activeSupplyRows.length}</div></div>
        <div class="summary-card" data-pstage="da_verificare" style="${cardStyle('da_verificare')}"><div class="label">🔍 Da Verificare</div><div class="value">${s.pipeline_da_verificare ?? 0}</div></div>
        <div class="summary-card warn" data-pstage="da_ordinare" style="${cardStyle('da_ordinare')}"><div class="label">🛒 Da Ordinare (No OF)</div><div class="value">${s.pipeline_da_ordinare ?? 0}</div></div>
        <div class="summary-card warn" data-pstage="da_completare" style="${cardStyle('da_completare')}"><div class="label">🟠 Da Completare</div><div class="value">${s.pipeline_da_completare ?? 0}</div></div>
        <div class="summary-card neg" data-pstage="of_ritardo" style="${cardStyle('of_ritardo')}"><div class="label">🔴 OF in Ritardo</div><div class="value">${s.pipeline_of_ritardo ?? 0}</div></div>
        <div class="summary-card" data-pstage="of_in_arrivo" style="${cardStyle('of_in_arrivo')}"><div class="label">🟡 OF in Arrivo</div><div class="value">${s.pipeline_of_in_arrivo ?? 0}</div></div>
        <div class="summary-card pos" data-pstage="in_magazzino_em" style="${cardStyle('in_magazzino_em')}"><div class="label">📦 In Magazzino (EM / Pronte DDT)</div><div class="value">${s.pipeline_in_magazzino_em ?? 0}</div></div>
        <div class="summary-card" data-pstage="ripristini_senza_forniture" style="${cardStyle('ripristini_senza_forniture')}"><div class="label">🛠️ Ripristini (Senza Forniture)</div><div class="value">${s.pipeline_ripristini_senza_forniture ?? 0}</div></div>
      `;
      sumEl.querySelectorAll('.summary-card[data-pstage]').forEach(el => {
        el.addEventListener('click', () => {
          copPipeStageFilter = el.dataset.pstage || 'all';
          loadCopPipeline();
        });
      });
    }

    const rows = copPipeStageFilter === 'all'
      ? activeSupplyRows
      : allRows.filter(r => r.pipeline_stage === copPipeStageFilter);

    // Ordina per priorità operativa: Nuove da esaminare in cima -> OF in ritardo -> Da ordinare -> Da completare -> OF in arrivo -> In magazzino -> Da verificare
    const stageOrder = { of_ritardo: 0, da_ordinare: 1, da_completare: 2, of_in_arrivo: 3, in_magazzino_em: 4, da_verificare: 5, ripristini_senza_forniture: 6 };
    rows.sort((a, b) => {
      const na = a.is_new ? 1 : 0;
      const nb = b.is_new ? 1 : 0;
      if (na !== nb) return nb - na;
      return (stageOrder[a.pipeline_stage] ?? 9) - (stageOrder[b.pipeline_stage] ?? 9);
    });

    tbody.innerHTML = '';
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted">Nessuna commessa in questa fase.</td></tr>';
      return;
    }

    for (const r of rows) {
      const ocHtml = r.oc_number
        ? (r.oc_url
            ? `<a href="${escapeHtml(r.oc_url)}" target="_blank" rel="noopener" class="badge pos" style="text-decoration:none">✅ OC ${escapeHtml(r.oc_number)}</a>`
            : `<span class="badge pos">✅ OC ${escapeHtml(r.oc_number)}</span>`)
        : '<span class="badge warn">⚠️ Manca OC</span>';

      let magHtml = '';
      if (r.pipeline_stage === 'ripristini_senza_forniture') {
        magHtml = '<span class="muted-small">🛠️ Nessuna fornitura</span>';
      } else if (r.no_of_required) {
        magHtml = '<span class="badge pos">📦 Senza OF</span>';
      } else if (r.tot_materiali === 0) {
        magHtml = '<span class="muted-small">Nessun art.</span>';
      } else {
        const parts = [];
        if (r.pronti_count > 0 || r.magazzino_count > 0) {
          parts.push(`<span class="badge pos">✅ ${r.pronti_count} pronti/mag.</span>`);
        }
        if (r.da_ordinare > 0) {
          parts.push(`<span class="badge warn">🛒 ${r.da_ordinare} da ord.</span>`);
        }
        magHtml = parts.join('<br>') || `<span class="muted-small">${r.tot_materiali} art.</span>`;
      }

      const ofList = r.of_list || [];
      const ofHtml = ofList.length > 0
        ? ofList.map(o => {
            const lbl = `OF ${o.doc_number} (${o.fornitore || '-'})`;
            return o.giobby_url
              ? `<a href="${escapeHtml(o.giobby_url)}" target="_blank" rel="noopener" style="font-size:12px;display:block">${escapeHtml(lbl)}</a>`
              : `<div style="font-size:12px">${escapeHtml(lbl)}</div>`;
          }).join('')
        : (r.da_ordinare > 0 ? '<span class="badge warn">⚠️ Da emettere</span>' : '<span class="muted-small">—</span>');

      let arrivoHtml = '<span class="muted-small">—</span>';
      if (ofList.length > 0) {
        arrivoHtml = ofList.map(o => {
          if (o.delay_days > 0) {
            return `<span class="badge neg" style="display:inline-block;margin:1px 0">🔴 +${o.delay_days}g (${escapeHtml(fmtDateIt(o.expected_date))})</span>`;
          }
          if (o.expected_date) {
            return `<span class="badge" style="background:#fef3c7;color:#92400e;display:inline-block;margin:1px 0">🟡 ${escapeHtml(fmtDateIt(o.expected_date))}</span>`;
          }
          return '<span class="muted-small" style="display:block">⚪ Senza data</span>';
        }).join('');
      } else if (r.em_list && r.em_list.length > 0) {
        arrivoHtml = '<span class="badge pos">✅ Ricevuti</span>';
      }

      const emList = r.em_list || [];
      const emHtml = emList.length > 0
        ? emList.map(e => {
            const lbl = `✅ EM ${e.doc_number}${e.doc_date ? ' (' + fmtDateIt(e.doc_date) + ')' : ''}`;
            return e.giobby_url
              ? `<a href="${escapeHtml(e.giobby_url)}" target="_blank" rel="noopener" class="badge pos" style="text-decoration:none;display:inline-block;margin:1px 0">${escapeHtml(lbl)}</a>`
              : `<span class="badge pos" style="display:inline-block;margin:1px 0">${escapeHtml(lbl)}</span>`;
          }).join('')
        : (ofList.length > 0 ? '<span class="muted-small">⏳ In attesa EM</span>' : '<span class="muted-small">—</span>');

      const ddtHtml = r.pipeline_stage === 'ripristini_senza_forniture'
        ? '<span class="badge" style="background:#f3e8ff;color:#6b21a8">🛠️ Solo Ripristino</span>'
        : (r.pipeline_stage === 'in_magazzino_em'
            ? '<span class="badge pos">🚚 Pronta per DDT</span>'
            : (r.pipeline_stage === 'of_ritardo'
                ? '<span class="badge neg">⛔ Bloccata (OF ritardo)</span>'
                : (r.pipeline_stage === 'da_completare'
                    ? `<span class="badge warn">🟠 Da completare (${r.da_ordinare} da ord.)</span>`
                    : '<span class="muted-small">⏳ In attesa merce</span>')));

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${escapeHtml(String(r.commessa || '').toUpperCase())}</strong>${r.is_new ? ' <span class="badge" style="background:#dbeafe;color:#1d4ed8;font-size:10px">✨ Nuova</span>' : ''}<br><span class="muted-small">${escapeHtml(String(r.cliente || '').toUpperCase())} · ${escapeHtml(r.agente)}</span>${r.data_posa ? `<br><span class="muted-small">📅 Posa: ${escapeHtml(fmtDateIt(r.data_posa))}</span>` : ''}</td>
        <td>${ocHtml}</td>
        <td>${magHtml}</td>
        <td>${ofHtml}</td>
        <td>${arrivoHtml}</td>
        <td>${emHtml}</td>
        <td>${ddtHtml}</td>
        <td style="white-space:nowrap"><button class="btn-ghost cop-pipe-det" data-key="${escapeHtml(r.commessa_key)}" type="button" style="padding:4px 8px;font-size:12px">📋 Prodotti (${r.tot_materiali})</button><button class="btn-ghost cop-pipe-storico" data-code="${escapeHtml(r.commessa)}" data-client="${escapeHtml(r.cliente || '')}" type="button" style="padding:4px 8px;font-size:12px;margin-left:4px" title="Sposta in Storico AI">🗄️ Storico</button></td>
      `;
      tbody.appendChild(tr);

      const detTr = document.createElement('tr');
      detTr.id = `cop-pipe-det-${r.commessa_key}`;
      if (!openDetIds.has(detTr.id)) detTr.className = 'hidden';
      const matsRows = (r.materiali || []).map(m => {
        const stMap = {
          pronto: '✅ Pronto / EM',
          in_stock: '📦 In Magazzino',
          in_ritardo: `🔴 Ritardo +${m.delay_days || 0}g`,
          in_attesa: '🟡 OF In Arrivo',
          da_ordinare: '🛒 Da Ordinare',
          da_verificare: '🔍 Da Verificare',
          non_da_ordinare: '— Escluso/Servizio'
        };
        let statoHtml = escapeHtml(stMap[m.stato] || m.stato);
        if (m.etichetta === 'servizio') {
          statoHtml = '<span class="badge pos">✅ Pronto (Servizio)</span>';
        } else if (m.etichetta === 'lavorazione_interna') {
          statoHtml = '<span class="badge pos">✅ Pronto (Lav. Interna)</span>';
        } else if (m.stato === 'da_ordinare') {
          statoHtml = `<button type="button" class="btn-ghost cop-pipe-da-ord-btn" data-key="${escapeHtml(m.mat_key)}" style="padding:2px 8px;font-size:12px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.12);color:#fbbf24;cursor:pointer" title="Clicca per indicare il fornitore e aggiungere in Da Ordinare">🛒 Da Ordinare</button>`;
        } else if (m.stato === 'non_da_ordinare') {
          statoHtml = `<span>— Escluso/Servizio</span> <button type="button" class="btn-ghost cop-pipe-da-ord-btn" data-key="${escapeHtml(m.mat_key)}" style="padding:1px 6px;font-size:11px;margin-left:4px" title="Aggiungi in Da Ordinare">+ 🛒</button>`;
        }
        const labelVal = m.etichetta || '';
        const labelHtml = `
          <div style="display:flex;align-items:center;gap:4px">
            <select class="cop-pipe-mat-label" data-key="${escapeHtml(m.mat_key)}" style="padding:2px 6px;font-size:11px;max-width:165px">
              <option value="" ${labelVal === '' ? 'selected' : ''}>Materiale</option>
              <option value="servizio" ${labelVal === 'servizio' ? 'selected' : ''}>🔧 Servizio (Pronto)</option>
              <option value="lavorazione_interna" ${labelVal === 'lavorazione_interna' ? 'selected' : ''}>🛠️ Lav. Interna (Pronto)</option>
              <option value="escluso" ${labelVal === 'escluso' ? 'selected' : ''}>🗑️ Escluso (no magazzino)</option>
            </select>
            <button type="button" class="btn-ghost cop-pipe-mat-remove" data-key="${escapeHtml(m.mat_key)}" data-desc="${escapeHtml(m.descrizione || '')}" style="padding:2px 6px;font-size:11px;color:#f87171" title="Elimina riga non rilevante per il magazzino">🗑️</button>
          </div>
        `;
        const fornHtml = `
          <div class="cop-pipe-forn-view" data-key="${escapeHtml(m.mat_key)}">${escapeHtml(m.fornitore || '-')}</div>
          <div class="cop-pipe-forn-editor hidden" data-key="${escapeHtml(m.mat_key)}" style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;margin-top:4px">
            <input type="text" class="cop-pipe-forn-inp" data-key="${escapeHtml(m.mat_key)}" placeholder="Indica fornitore..." value="${escapeHtml(m.fornitore || '')}" style="width:140px;padding:3px 6px;font-size:12px" />
            <input type="text" class="cop-pipe-of-inp" data-key="${escapeHtml(m.mat_key)}" list="cop-pipe-of-datalist" placeholder="N° ODA Giobby (se ordinato)..." value="${escapeHtml(m.of_num || '')}" style="width:160px;padding:3px 6px;font-size:12px" />
            <button type="button" class="btn-primary cop-pipe-forn-save" data-key="${escapeHtml(m.mat_key)}" style="padding:3px 8px;font-size:11px">✓ Salva</button>
            <button type="button" class="btn-ghost cop-pipe-forn-cancel" data-key="${escapeHtml(m.mat_key)}" style="padding:3px 6px;font-size:11px">✕</button>
          </div>
        `;
        const odaHtml = m.of_num
          ? (m.of_url
              ? `<a href="${escapeHtml(m.of_url)}" target="_blank" rel="noopener" class="badge" style="background:rgba(245,158,11,0.16);color:#fbbf24;text-decoration:none">OF ${escapeHtml(m.of_num)} ↗</a>`
              : `<span class="badge" style="background:rgba(245,158,11,0.16);color:#fbbf24">OF ${escapeHtml(m.of_num)}</span>`)
          : '<span class="muted-small">-</span>';
        const arrivoMat = m.arrivo_previsto || m.expected_date;
        return `<tr>
          <td><code>${escapeHtml(m.codice || '-')}</code></td>
          <td>${escapeHtml(m.descrizione)}</td>
          <td>${m.qty ?? '-'} ${escapeHtml(m.um || '')}</td>
          <td>${statoHtml}</td>
          <td>${labelHtml}</td>
          <td>${fornHtml}</td>
          <td>${odaHtml}</td>
          <td>${arrivoMat ? escapeHtml(fmtDateIt(arrivoMat)) : '-'}</td>
        </tr>`;
      }).join('');
      detTr.innerHTML = `
        <td colspan="8" style="background:rgba(15,23,42,0.03);padding:10px 14px">
          <table class="data-table" style="font-size:12px">
            <thead><tr><th>Codice</th><th>Articolo</th><th>Q.tà</th><th>Stato Magazzino</th><th>Etichetta</th><th>Fornitore</th><th>ODA Giobby</th><th>Arrivo Previsto</th></tr></thead>
            <tbody>${matsRows || '<tr><td colspan="8" class="muted">Nessun materiale associato.</td></tr>'}</tbody>
          </table>
        </td>
      `;
      tbody.appendChild(detTr);
    }

    tbody.querySelectorAll('.cop-pipe-det').forEach(btn => {
      btn.addEventListener('click', () => {
        const det = document.getElementById(`cop-pipe-det-${btn.dataset.key}`);
        if (det) det.classList.toggle('hidden');
      });
    });
    tbody.querySelectorAll('.cop-pipe-da-ord-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        const editor = tbody.querySelector(`.cop-pipe-forn-editor[data-key="${CSS.escape(key)}"]`);
        if (!editor) return;
        editor.classList.remove('hidden');
        const inp = editor.querySelector('.cop-pipe-forn-inp');
        if (inp) {
          inp.focus();
          inp.select();
        }
      });
    });
    tbody.querySelectorAll('.cop-pipe-forn-cancel').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        const editor = tbody.querySelector(`.cop-pipe-forn-editor[data-key="${CSS.escape(key)}"]`);
        if (editor) editor.classList.add('hidden');
      });
    });
    const saveDaOrdinareWithForn = async (key) => {
      const editor = tbody.querySelector(`.cop-pipe-forn-editor[data-key="${CSS.escape(key)}"]`);
      const inp = editor?.querySelector('.cop-pipe-forn-inp');
      const ofInp = editor?.querySelector('.cop-pipe-of-inp');
      const saveBtn = editor?.querySelector('.cop-pipe-forn-save');
      const fornitore = inp?.value.trim() || '';
      const ofNum = ofInp?.value.trim() || '';
      if (saveBtn) saveBtn.disabled = true;
      try {
        await api('/api/hub/cruscotto-operativo/material-override', {
          method: 'POST',
          body: JSON.stringify({
            mat_key: key,
            da_ordinare: !ofNum,
            fornitore,
            of_num: ofNum,
            etichetta: ''
          })
        });
        await loadCopPipeline();
      } catch (err) {
        if (saveBtn) saveBtn.disabled = false;
        alert(`Errore salvataggio: ${err.message}`);
      }
    };
    tbody.querySelectorAll('.cop-pipe-forn-save').forEach(btn => {
      btn.addEventListener('click', () => saveDaOrdinareWithForn(btn.dataset.key));
    });
    tbody.querySelectorAll('.cop-pipe-forn-inp, .cop-pipe-of-inp').forEach(inp => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveDaOrdinareWithForn(inp.dataset.key);
        } else if (e.key === 'Escape') {
          const editor = tbody.querySelector(`.cop-pipe-forn-editor[data-key="${CSS.escape(inp.dataset.key)}"]`);
          if (editor) editor.classList.add('hidden');
        }
      });
    });
    tbody.querySelectorAll('.cop-pipe-mat-label').forEach(sel => {
      sel.addEventListener('change', async () => {
        const key = sel.dataset.key;
        const val = sel.value;
        sel.disabled = true;
        try {
          const payload = { mat_key: key, etichetta: val };
          if (val) payload.da_ordinare = false;
          await api('/api/hub/cruscotto-operativo/material-override', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          await loadCopPipeline();
        } catch (err) {
          sel.disabled = false;
          alert(`Errore salvataggio etichetta: ${err.message}`);
        }
      });
    });
    tbody.querySelectorAll('.cop-pipe-mat-remove').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.key;
        const desc = btn.dataset.desc || 'questa riga';
        if (!window.confirm(`Rimuovere "${desc}" dal magazzino?\nLa riga non sarà più conteggiata tra i materiali da ordinare o pronti.`)) return;
        btn.disabled = true;
        try {
          await api('/api/hub/cruscotto-operativo/material-override', {
            method: 'POST',
            body: JSON.stringify({ mat_key: key, etichetta: 'escluso', da_ordinare: false })
          });
          await loadCopPipeline();
        } catch (err) {
          btn.disabled = false;
          alert(`Errore rimozione riga: ${err.message}`);
        }
      });
    });
    tbody.querySelectorAll('.cop-pipe-storico').forEach(btn => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code || '';
        const client = btn.dataset.client || '';
        if (!code) return;
        btn.disabled = true;
        btn.textContent = 'Sposto...';
        try {
          await api('/api/hub/commessa/move-to-storico', {
            method: 'POST',
            body: JSON.stringify({ quote_code: code, id: code, client_name: client, storico_scope: 'magazzino' })
          });
          await Promise.all([loadCopPipeline(), loadExplorer().catch(() => {})]);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '🗄️ Storico';
          alert(`Errore spostamento in Storico: ${err.message}`);
        }
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#cop-pipe-refresh')?.addEventListener('click', loadCopPipeline);
$('#cop-pipe-year')?.addEventListener('change', loadCopPipeline);
$('#cop-pipe-search')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadCopPipeline(); });

// --- MODAL CREA EM DA SCANSIONE DDT / FATTURA ---
function renderEmScanRow(row = {}) {
  const defaultStorage = $('#em-scan-storage')?.value || 'G26';
  const rowStorage = row.idStorage || defaultStorage;
  let priceCheckHtml = '<span class="muted-small">—</span>';
  const exp = Number(row.expected_price) || 0;
  const docP = Number(row.price) || 0;
  if (exp > 0) {
    const refTxt = `Rif. ${fmtEur(exp)}`;
    if (row.price_status === 'higher') {
      priceCheckHtml = `<span class="badge neg" title="${escapeHtml(row.expected_price_source || '')}">🔴 +${row.price_diff_pct}% (${refTxt})</span>`;
    } else if (row.price_status === 'lower') {
      priceCheckHtml = `<span class="badge pos" title="${escapeHtml(row.expected_price_source || '')}">🟢 ${row.price_diff_pct}% (${refTxt})</span>`;
    } else if (row.price_status === 'ok' && docP > 0) {
      priceCheckHtml = `<span class="badge pos" title="${escapeHtml(row.expected_price_source || '')}">✅ OK (${refTxt})</span>`;
    } else {
      priceCheckHtml = `<span class="muted-small" title="${escapeHtml(row.expected_price_source || '')}">${refTxt}</span>`;
    }
  } else if (docP > 0) {
    priceCheckHtml = '<span class="muted-small">Nessun rif.</span>';
  }
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input type="text" class="em-row-code" value="${escapeHtml(row.idMaterial || row.code || '')}" title="${escapeHtml(row.idMaterial || row.code || '')}" placeholder="Auto" style="width:100%;padding:4px 7px;font-size:12px" /></td>
    <td><input type="text" class="em-row-type" value="${escapeHtml(row.product_type || '')}" title="${escapeHtml(row.product_type || '')}" placeholder="Tipo / Cod. forn." style="width:100%;padding:4px 7px;font-size:12px" /></td>
    <td><input type="text" class="em-row-cat" list="em-scan-cat-datalist" value="${escapeHtml(row.category || '')}" title="${escapeHtml(row.category || '')}" placeholder="Categoria..." style="width:100%;padding:4px 7px;font-size:12px" /></td>
    <td><input type="text" class="em-row-desc" value="${escapeHtml(row.description || '')}" title="${escapeHtml(row.description || '')}" placeholder="Descrizione articolo" style="width:100%;padding:4px 7px;font-size:12px" /></td>
    <td><input type="text" class="em-row-um" value="${escapeHtml(row.uom || 'PZ')}" placeholder="UM" style="width:100%;padding:4px 7px;font-size:12px;text-transform:uppercase" /></td>
    <td><input type="number" class="em-row-qty" step="0.01" min="0.01" value="${escapeHtml(String(row.qty ?? 1))}" style="width:100%;padding:4px 7px;font-size:12px" /></td>
    <td><input type="number" class="em-row-price" step="0.0001" min="0" value="${escapeHtml(String(row.price ?? 0))}" style="width:100%;padding:4px 7px;font-size:12px" /></td>
    <td>${priceCheckHtml}</td>
    <td>
      <select class="em-row-storage" style="width:100%;padding:4px 7px;font-size:12px">
        <option value="G26" ${rowStorage === 'G26' ? 'selected' : ''}>G26 — GIACENZA 26</option>
        <option value="CCIW" ${rowStorage === 'CCIW' ? 'selected' : ''}>CCIW — CV ITALWOOD</option>
        <option value="MB" ${rowStorage === 'MB' ? 'selected' : ''}>MB — MAGAZZINO BASE PR</option>
      </select>
    </td>
    <td><button type="button" class="btn-ghost em-row-del" style="padding:2px 6px;font-size:11px">🗑️</button></td>
  `;
  tr.querySelector('.em-row-del')?.addEventListener('click', () => tr.remove());
  return tr;
}

function refreshEmScanHighlights() {
  const modal = $('#em-scan-modal');
  if (!modal) return;
  const topIds = ['#em-scan-supplier', '#em-scan-contact-id', '#em-scan-docnum', '#em-scan-docdate', '#em-scan-ref'];
  for (const sel of topIds) {
    const el = $(sel);
    if (!el) continue;
    el.classList.toggle('em-field-missing', !String(el.value || '').trim());
  }
  modal.querySelectorAll('#em-scan-rows-tbody tr').forEach(tr => {
    ['.em-row-code', '.em-row-type', '.em-row-cat', '.em-row-desc', '.em-row-um'].forEach(sel => {
      const el = tr.querySelector(sel);
      if (el) el.classList.toggle('em-field-missing', !String(el.value || '').trim());
    });
    ['.em-row-qty', '.em-row-price'].forEach(sel => {
      const el = tr.querySelector(sel);
      if (el) {
        const raw = String(el.value || '').trim();
        el.classList.toggle('em-field-missing', !raw || Number(raw) <= 0);
      }
    });
  });
}

function openEmScanModal() {
  const modal = $('#em-scan-modal');
  if (!modal) return;
  emMatchedOfId = '';
  $('#em-scan-status').textContent = 'Carica una scansione (PNG/JPG), PDF o FatturaPA XML per estrarre fornitore e righe, verificare se la EM esiste già, controllare i prezzi di acquisto e scegliere il magazzino.';
  const vbox = $('#em-scan-verify-box');
  if (vbox) { vbox.innerHTML = ''; vbox.classList.add('hidden'); }
  $('#em-scan-docdate').value = new Date().toISOString().slice(0, 10);
  const tbody = $('#em-scan-rows-tbody');
  if (tbody && tbody.children.length === 0) tbody.appendChild(renderEmScanRow({}));
  refreshEmScanHighlights();
  modal.classList.remove('hidden');
}

$('#em-scan-modal')?.addEventListener('input', (e) => {
  if (e.target && e.target.matches('input, select')) refreshEmScanHighlights();
});
$('#em-scan-modal')?.addEventListener('change', (e) => {
  if (e.target && e.target.matches('input, select')) refreshEmScanHighlights();
});

const EM_SUPPLIER_MAP_KEY = 'em_scan_supplier_map_v1';
let emAvailableSuppliers = [];
let emLastScannedSupplierName = '';
let emMatchedOfId = '';

function normalizeEmSupplierKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}
function loadEmSupplierMap() {
  try {
    return JSON.parse(localStorage.getItem(EM_SUPPLIER_MAP_KEY) || '{}') || {};
  } catch {
    return {};
  }
}
function rememberEmSupplierMapping(rawName, id, giobbyName = '') {
  const numId = Number(id) || 0;
  if (!numId) return;
  const map = loadEmSupplierMap();
  const entry = { id: numId, name: String(giobbyName || rawName || '').trim() };
  const k1 = normalizeEmSupplierKey(rawName);
  const k2 = normalizeEmSupplierKey(giobbyName);
  if (k1) map[k1] = entry;
  if (k2) map[k2] = entry;
  try { localStorage.setItem(EM_SUPPLIER_MAP_KEY, JSON.stringify(map)); } catch {}
}
function getRememberedEmSupplier(rawName) {
  const k = normalizeEmSupplierKey(rawName);
  if (!k) return null;
  const map = loadEmSupplierMap();
  return map[k] || null;
}

function populateEmSupplierSuggestions(suppliers = [], queryName = '') {
  emAvailableSuppliers = Array.isArray(suppliers) ? suppliers : [];
  const dl = $('#em-scan-supplier-datalist');
  if (dl) {
    dl.innerHTML = emAvailableSuppliers
      .map(s => `<option value="${escapeHtml(s.name)}" label="ID #${escapeHtml(String(s.id))}"></option>`)
      .join('');
  }
  const sel = $('#em-scan-supplier-suggest');
  if (!sel) return;
  const currentId = Number($('#em-scan-contact-id')?.value || 0);
  if (currentId > 0 || emAvailableSuppliers.length === 0) {
    sel.classList.add('hidden');
    sel.innerHTML = '';
    return;
  }
  const qTokens = normalizeEmSupplierKey(queryName).split(' ').filter(t => t.length >= 3 && !['srl', 'spa', 'snc', 'sas', 'srls'].includes(t));
  const ranked = emAvailableSuppliers
    .map(s => {
      const nLow = normalizeEmSupplierKey(s.name);
      const hits = qTokens.filter(t => nLow.includes(t)).length;
      return { ...s, hits };
    })
    .sort((a, b) => b.hits - a.hits || a.name.localeCompare(b.name, 'it'));
  const topList = ranked.slice(0, 120);
  sel.innerHTML = `<option value="">-- Proponi da anagrafica Giobby (${emAvailableSuppliers.length} contatti) --</option>` +
    topList.map(s => `<option value="${escapeHtml(String(s.id))}" data-name="${escapeHtml(s.name)}">${s.hits > 0 ? '★ ' : ''}${s.idVendor ? `${escapeHtml(s.idVendor)} | ` : ''}${escapeHtml(s.name)} (ID #${escapeHtml(String(s.id))})</option>`).join('');
  sel.classList.remove('hidden');
}

$('#em-scan-supplier-suggest')?.addEventListener('change', () => {
  const sel = $('#em-scan-supplier-suggest');
  const opt = sel?.selectedOptions?.[0];
  const id = Number(sel?.value || 0);
  if (!id || !opt) return;
  const gName = opt.getAttribute('data-name') || '';
  $('#em-scan-contact-id').value = String(id);
  if (gName) $('#em-scan-supplier').value = gName;
  rememberEmSupplierMapping(emLastScannedSupplierName || gName, id, gName);
  sel.classList.add('hidden');
  refreshEmScanHighlights();
});

$('#em-scan-supplier')?.addEventListener('input', () => {
  const val = String($('#em-scan-supplier')?.value || '').trim();
  if (!val) return;
  const key = normalizeEmSupplierKey(val);
  const exact = emAvailableSuppliers.find(s => normalizeEmSupplierKey(s.name) === key);
  if (exact) {
    $('#em-scan-contact-id').value = String(exact.id);
    rememberEmSupplierMapping(emLastScannedSupplierName || exact.name, exact.id, exact.name);
    $('#em-scan-supplier-suggest')?.classList.add('hidden');
    refreshEmScanHighlights();
    return;
  }
  const rem = getRememberedEmSupplier(val);
  if (rem?.id) {
    $('#em-scan-contact-id').value = String(rem.id);
    $('#em-scan-supplier-suggest')?.classList.add('hidden');
    refreshEmScanHighlights();
  }
});

$('#em-scan-contact-id')?.addEventListener('change', () => {
  const id = Number($('#em-scan-contact-id')?.value || 0);
  const supName = String($('#em-scan-supplier')?.value || '').trim();
  if (id > 0 && supName) {
    rememberEmSupplierMapping(emLastScannedSupplierName || supName, id, supName);
    $('#em-scan-supplier-suggest')?.classList.add('hidden');
  }
});

$('#cop-pipe-new-em-btn')?.addEventListener('click', openEmScanModal);
$('#em-scan-close')?.addEventListener('click', () => $('#em-scan-modal')?.classList.add('hidden'));
$('#em-scan-cancel')?.addEventListener('click', () => $('#em-scan-modal')?.classList.add('hidden'));
$('#em-scan-add-row')?.addEventListener('click', () => {
  $('#em-scan-rows-tbody')?.appendChild(renderEmScanRow({}));
  refreshEmScanHighlights();
});
$('#em-scan-storage')?.addEventListener('change', () => {
  const val = $('#em-scan-storage').value;
  document.querySelectorAll('#em-scan-rows-tbody .em-row-storage').forEach(sel => { sel.value = val; });
});

$('#em-scan-parse-btn')?.addEventListener('click', async () => {
  const fileInp = $('#em-scan-file');
  const file = fileInp?.files?.[0];
  if (!file) {
    alert('Seleziona prima un file (scansione immagine, PDF o XML).');
    return;
  }
  const btn = $('#em-scan-parse-btn');
  const statusEl = $('#em-scan-status');
  btn.disabled = true;
  btn.textContent = 'Analisi in corso...';
  statusEl.textContent = `Lettura di ${file.name}...`;
  try {
    const base64Data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Errore lettura file'));
      reader.readAsDataURL(file);
    });
    const res = await api('/api/hub/giobby/em/parse-scan', {
      method: 'POST',
      body: JSON.stringify({ fileName: file.name, mimeType: file.type, base64Data })
    });
    emLastScannedSupplierName = String(res.supplier_name || '').trim();
    emMatchedOfId = String(res.matched_of_id || (res.rows || []).find(r => r.matched_of_id)?.matched_of_id || '').trim();
    const rememberedSup = !res.matched_supplier?.id ? getRememberedEmSupplier(emLastScannedSupplierName) : null;
    const resolvedSup = res.matched_supplier?.id ? res.matched_supplier : rememberedSup;
    if (resolvedSup?.id) {
      rememberEmSupplierMapping(emLastScannedSupplierName, resolvedSup.id, resolvedSup.name);
    }
    $('#em-scan-supplier').value = resolvedSup?.name || res.supplier_name || '';
    $('#em-scan-contact-id').value = resolvedSup?.id || '';
    populateEmSupplierSuggestions(res.available_suppliers || [], emLastScannedSupplierName);
    $('#em-scan-docnum').value = res.doc_number || '';
    $('#em-scan-docdate').value = res.doc_date || new Date().toISOString().slice(0, 10);
    $('#em-scan-ref').value = [res.reference, res.of_number ? `ODA ${res.of_number}` : ''].filter(Boolean).join(' · ');
    const catDl = $('#em-scan-cat-datalist');
    if (catDl && Array.isArray(res.available_categories)) {
      catDl.innerHTML = res.available_categories.map(c => `<option value="${escapeHtml(c)}"></option>`).join('');
    }
    const tbody = $('#em-scan-rows-tbody');
    tbody.innerHTML = '';
    for (const r of (res.rows || [])) {
      tbody.appendChild(renderEmScanRow(r));
    }
    if ((res.rows || []).length === 0) tbody.appendChild(renderEmScanRow({}));
    refreshEmScanHighlights();
    const ofMatchedNums = [...new Set((res.rows || []).map(r => r.matched_of_number).filter(Boolean))];
    const ofBadge = ofMatchedNums.length > 0 ? ` · Abbinato codice interno da <strong>OF ${escapeHtml(ofMatchedNums.join(', '))}</strong>` : '';
    statusEl.innerHTML = `✅ Estratte <strong>${(res.rows || []).length}</strong> righe (${escapeHtml(res.parser || '')}). ${resolvedSup ? `Fornitore Giobby abbinato: <strong>${escapeHtml(resolvedSup.name)}</strong> (#${resolvedSup.id})` : 'Fornitore non abbinato automaticamente: scegli dall\'anagrafica Giobby sotto ID Contatto.'}${ofBadge}`;
    const vbox = $('#em-scan-verify-box');
    if (vbox) {
      const emMatches = res.existing_em_matches || [];
      const ps = res.price_check_summary || {};
      const emBanner = emMatches.length > 0
        ? `<div style="padding:8px 10px;border-radius:8px;border:1px solid rgba(245,158,11,0.5);background:rgba(245,158,11,0.12);margin-bottom:8px">
            <strong>⚠️ ${res.em_already_exists ? 'ATTENZIONE: EM probabilmente già presente su Giobby!' : 'Possibili EM correlate su Giobby:'}</strong>
            <ul style="margin:6px 0 0 18px;padding:0;font-size:12px">
              ${emMatches.map(m => {
                const refText = [m.reference, m.commessa_code && !String(m.reference || '').includes(m.commessa_code) ? m.commessa_code : ''].filter(Boolean).join(' · ') || m.note || '';
                const emCodes = [...new Set((m.matched_rows || []).map(r => r.em_code).filter(Boolean))];
                const refHtml = refText ? ` · Rif: <strong>${escapeHtml(refText)}</strong>` : '';
                const codesHtml = emCodes.length > 0 ? ` · Cod: <code>${escapeHtml(emCodes.join(', '))}</code>` : '';
                return `<li><strong>EM ${escapeHtml(m.doc_number)}</strong> (${escapeHtml(fmtDateIt(m.doc_date))}) · ${escapeHtml(m.supplier)}${refHtml}${codesHtml} · <em>${escapeHtml((m.match_reasons || []).join(' + '))}</em>${m.giobby_url ? ` <a href="${escapeHtml(m.giobby_url)}" target="_blank" rel="noopener">Apri EM ↗</a>` : ''}</li>`;
              }).join('')}
            </ul>
          </div>`
        : `<div style="padding:6px 10px;border-radius:8px;border:1px solid rgba(34,197,94,0.35);background:rgba(34,197,94,0.08);margin-bottom:8px;font-size:12px">✅ Nessuna EM duplicata trovata su Giobby per questo fornitore / numero / quantitativi.</div>`;
      const priceBanner = `<div style="font-size:12px">💶 <strong>Verifica Prezzi di Acquisto:</strong> ${ps.with_doc_price || 0}/${ps.total_rows || 0} righe con prezzo · <span style="color:#4ade80">OK: ${ps.matches_ok || 0}</span> · <span style="color:#f87171">Più alti: ${ps.alerts_higher || 0}</span> · <span style="color:#38bdf8">Più bassi: ${ps.savings_lower || 0}</span></div>`;
      vbox.innerHTML = emBanner + priceBanner;
      vbox.classList.remove('hidden');
    }
  } catch (err) {
    statusEl.innerHTML = `<span style="color:#f87171">Errore analisi: ${escapeHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '🔍 Analizza Scansione / PDF / XML';
  }
});

$('#em-scan-create-btn')?.addEventListener('click', async () => {
  const btn = $('#em-scan-create-btn');
  const statusEl = $('#em-scan-status');
  const rows = Array.from(document.querySelectorAll('#em-scan-rows-tbody tr')).map(tr => ({
    idMaterial: tr.querySelector('.em-row-code')?.value.trim() || '',
    product_type: tr.querySelector('.em-row-type')?.value.trim() || '',
    category: tr.querySelector('.em-row-cat')?.value.trim() || '',
    description: tr.querySelector('.em-row-desc')?.value.trim() || '',
    uom: tr.querySelector('.em-row-um')?.value.trim().toUpperCase() || 'PZ',
    qty: Number(tr.querySelector('.em-row-qty')?.value) || 1,
    price: Number(tr.querySelector('.em-row-price')?.value) || 0,
    idStorage: tr.querySelector('.em-row-storage')?.value || $('#em-scan-storage')?.value || 'G26'
  })).filter(r => r.description || r.idMaterial);

  if (rows.length === 0) {
    alert('Inserisci almeno una riga valida.');
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Creazione su Giobby...';
  try {
    const res = await api('/api/hub/giobby/em/create', {
      method: 'POST',
      body: JSON.stringify({
        supplierName: $('#em-scan-supplier')?.value.trim() || '',
        idContact: Number($('#em-scan-contact-id')?.value) || null,
        idStorage: $('#em-scan-storage')?.value || 'G26',
        docNumber: $('#em-scan-docnum')?.value.trim() || '',
        docDate: $('#em-scan-docdate')?.value || '',
        reference: $('#em-scan-ref')?.value.trim() || '',
        note: $('#em-scan-note')?.value.trim() || '',
        createSupplierIfMissing: Boolean($('#em-scan-create-supplier')?.checked),
        createNewProducts: Boolean($('#em-scan-create-products')?.checked),
        updatePricelist: Boolean($('#em-scan-update-pricelist')?.checked),
        matchedOfId: emMatchedOfId,
        rows
      })
    });
    const targetUrl = res.giobby_url || 'https://app.giobby.com/Giobby00554/company/GoodsReceiptIssue.xhtml?ftrID=g_receipt_v';
    const linkHtml = ` <a href="${escapeHtml(targetUrl)}" target="_blank" rel="noopener" class="btn-primary" style="display:inline-block;padding:3px 10px;font-size:12px;margin-left:8px;text-decoration:none">Apri EM su Giobby ↗</a>`;
    const extraInfo = [
      res.created_supplier_id ? `Fornitore creato (#${res.created_supplier_id})` : '',
      res.created_products_count ? `${res.created_products_count} prodotti creati` : '',
      res.updated_pricelist_count ? `Listino aggiornato (${res.updated_pricelist_count})` : ''
    ].filter(Boolean).join(' · ');
    statusEl.innerHTML = `<span style="color:#4ade80">✅ Entrata Merci creata su Giobby (Magazzino <strong>${escapeHtml(res.storage)}</strong>${res.doc_number ? ` · N° ${escapeHtml(res.doc_number)}` : ''})${extraInfo ? ` — ${escapeHtml(extraInfo)}` : ''}!</span>${linkHtml}`;
    await loadCopPipeline();
  } catch (err) {
    statusEl.innerHTML = `<span style="color:#f87171">Errore creazione EM: ${escapeHtml(err.message)}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '✅ Crea Entrata Merci su Giobby';
  }
});

async function loadCruscottoOperativo() {
  if (copActiveMode === 'pipeline') {
    return loadCopPipeline();
  }
  if (copActiveMode === 'nc') {
    const iframe = $('#cop-nc-iframe');
    if (iframe && !iframe.getAttribute('src')) {
      iframe.setAttribute('src', '/nc/index.html?v=3.9&embedded=1');
    }
    return;
  }
  const q = $('#cop-search')?.value.trim() || '';
  const section = $('#cop-section')?.value || 'regia_pose';
  const year = $('#cop-year')?.value || '2026';
  const thead = $('#cop-thead');
  const tbody = $('#cop-tbody');
  const titleEl = $('#cop-title');
  if (!thead || !tbody) return;
  tbody.innerHTML = '<tr><td colspan="10">Caricamento regia preparazione pose...</td></tr>';

  try {
    const data = await api(`/api/hub/cruscotto-operativo?q=${encodeURIComponent(q)}&section=${encodeURIComponent(section)}&year=${encodeURIComponent(year)}&limit=1000`);
    const s = data.summary || {};
    $('#cop-summary').innerHTML = `
      <div class="summary-card" style="cursor:pointer" data-sec="urgenze_pose"><span>🔥 Urgenze Posa</span><strong class="neg">${fmtNumIt(s.urgenze_pose)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="regia_pose"><span>🔴 Bloccanti</span><strong class="neg">${fmtNumIt(s.bloccanti_rossi)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="regia_pose"><span>🟡 A Rischio</span><strong class="badge-warn">${fmtNumIt(s.a_rischio_gialli)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="regia_pose"><span>🟢 Pronte Posa</span><strong class="pos">${fmtNumIt(s.pronte_verdi)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="lavorazioni_esterne"><span>🏭 Lav. Esterne</span><strong>${fmtNumIt(s.lavorazioni_esterne_aperte)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="lavorazioni_esterne"><span>🎨 Manca Campione</span><strong class="neg">${fmtNumIt(s.manca_campione)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="da_ordinare"><span>🛒 Da Ordinare</span><strong class="neg">${fmtNumIt(s.da_ordinare)}</strong></div>
      <div class="summary-card" style="cursor:pointer" data-sec="of_ritardo"><span>⏰ OF in Ritardo</span><strong class="neg">${fmtNumIt(s.of_ritardo)}</strong></div>
    `;
    document.querySelectorAll('#cop-summary .summary-card[data-sec]').forEach(el => {
      el.addEventListener('click', () => {
        if ($('#cop-section')) $('#cop-section').value = el.dataset.sec;
        loadCruscottoOperativo();
      });
    });

    if (section === 'regia_pose' || section === 'urgenze_pose') {
      const list = section === 'urgenze_pose' ? (data.urgenze_pose || []) : (data.regia_pose || []);
      if (titleEl) {
        titleEl.textContent = section === 'urgenze_pose'
          ? `🔥 Urgenze Posa (prossimi 14 gg) — ${fmtNumIt(list.length)} commesse`
          : `🎯 Regia Preparazione Pose — ${fmtNumIt(list.length)} commesse`;
      }
      thead.innerHTML = '<tr><th>Semaforo</th><th>Commessa</th><th>Cliente</th><th>Data Posa</th><th>Posatore</th><th>Magazzino</th><th>Ordini Fornitori (OF)</th><th>Lav. Esterne / Campioni</th><th>Blocchi / Note</th><th>Azioni</th></tr>';
      if (!list.length) {
        tbody.innerHTML = '<tr><td colspan="10">Nessuna commessa trovata.</td></tr>';
        return;
      }
      tbody.innerHTML = '';
      for (const r of list) {
        const semBadge = r.semaforo === 'ROSSO'
          ? '<span class="badge-err">🔴 BLOCCO</span>'
          : r.semaforo === 'GIALLO'
            ? '<span class="badge-warn">🟡 RISCHIO</span>'
            : '<span class="badge-ok">🟢 PRONTA</span>';
        const daysTxt = r.days_to_posa === null
          ? ''
          : r.days_to_posa < 0
            ? `<div style="font-size:11px;color:#f87171">Scaduta da ${Math.abs(r.days_to_posa)} gg</div>`
            : `<div style="font-size:11px;color:var(--text-muted)">tra ${r.days_to_posa} gg</div>`;

        const ofHtml = (r.of_list || []).length > 0
          ? r.of_list.map(o => {
              const tag = o.alert === 'BLOCCANTE' ? '🔴' : o.alert === 'A_RISCHIO' ? '🟡' : o.is_closed ? '✅' : '⏳';
              const link = o.giobby_url
                ? `<a href="${escapeHtml(o.giobby_url)}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline">OF ${escapeHtml(o.doc_number)}</a>`
                : `OF ${escapeHtml(o.doc_number)}`;
              const arr = o.expected_date ? ` → ${fmtDateIt(o.expected_date)}` : '';
              const delOfBtn = `<button class="btn-ghost cop-excl-of" data-doc="${escapeHtml(o.doc_number)}" title="Elimina OF da tutto il Cruscotto Operativo" type="button" style="padding:0 4px;font-size:11px;margin-left:4px;opacity:0.75">×</button>`;
              return `<div style="font-size:12px">${tag} ${link}${arr}${delOfBtn}</div>`;
            }).join('')
          : (r.da_ordinare > 0 ? `<span class="badge-err">${r.da_ordinare} da ordinare</span>` : '<span class="muted-small">-</span>');

        const lavHtml = r.lavorazioni_esterne_open > 0 || r.manca_campione > 0 || r.lavorazioni_pending > 0
          ? `<div>${r.lavorazioni_esterne_open} esterne / ${r.lavorazioni_pending} tot</div>` +
            (r.manca_campione > 0 ? `<div style="font-size:11px;color:#f87171">🎨 Manca campione (${r.manca_campione})</div>` : '')
          : '<span class="muted-small">-</span>';

        const ocBadge = r.oc_url
          ? `<div><a href="${escapeHtml(r.oc_url)}" target="_blank" rel="noopener" title="Apri OC su Giobby" style="color:#38bdf8;font-size:11px;text-decoration:underline">${r.oc_number ? `OC ${escapeHtml(r.oc_number)}` : 'OC Giobby'} ↗</a></div>`
          : '';

        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td>${semBadge}</td>
          <td><strong>${escapeHtml(String(r.commessa || '').toUpperCase())}</strong>${ocBadge}</td>
          <td>${escapeHtml(String(r.cliente || '').toUpperCase())}</td>
          <td><strong>${escapeHtml(fmtDateIt(r.data_posa))}</strong>${daysTxt}</td>
          <td>${escapeHtml(r.posatore || '-')}</td>
          <td>${r.magazzino_count > 0 ? `${r.magazzino_count} in casa` : '-'}</td>
          <td>${ofHtml}</td>
          <td>${lavHtml}</td>
          <td style="font-size:12px">${escapeHtml((r.blocchi || []).join(' · ') || '-')}${r.nota_regia ? `<div class="muted-small">${escapeHtml(r.nota_regia)}</div>` : ''}</td>
          <td style="white-space:nowrap">
            <button class="btn-ghost cop-toggle-det" data-key="${escapeHtml(r.commessa_key)}" type="button" style="padding:4px 8px;font-size:12px">📋 Dettaglio</button>
            <button class="btn-ghost cop-toggle-ready" data-key="${escapeHtml(r.commessa_key)}" data-ready="${r.pronto_posa ? '1' : '0'}" type="button" style="padding:4px 8px;font-size:12px">${r.pronto_posa ? '↩️ Riapri' : '✅ Pronta'}</button>
          </td>
        `;
        tbody.appendChild(tr);

        const detTr = document.createElement('tr');
        detTr.id = `cop-det-${r.commessa_key}`;
        detTr.className = 'hidden';
        const matFiltered = (r.materiali || []).filter(m => !(m.qty === 0 && /prezzi si intendono|tempisitche|tempistiche|extra sconto/i.test(m.descrizione)));
        const matTableRows = matFiltered.map(m => {
          const stBadge = /pronto|in_stock/i.test(m.stato)
            ? '<span class="badge-ok">Pronto</span>'
            : /ritardo/i.test(m.stato)
              ? '<span class="badge-err">In ritardo</span>'
              : /ordinare/i.test(m.stato) && m.stato !== 'non_da_ordinare'
                ? '<span class="badge-warn">Da ordinare</span>'
                : m.stato === 'non_da_ordinare'
                  ? '<span class="muted-small">Non da ordinare</span>'
                  : `<span class="badge">${escapeHtml(m.stato)}</span>`;
          return `
            <tr>
              <td><code>${escapeHtml(m.codice)}</code></td>
              <td style="white-space:normal;max-width:380px">${escapeHtml(m.descrizione)}</td>
              <td style="white-space:nowrap"><strong>${fmtNumIt(m.qty, m.qty % 1 ? 2 : 0)}</strong> ${escapeHtml(m.um)}</td>
              <td><input type="checkbox" class="cop-mat-ord" data-key="${escapeHtml(m.mat_key)}" ${m.da_ordinare_flag ? 'checked' : ''} style="width:auto" title="Seleziona se questa riga va ordinata" /></td>
              <td><input type="text" class="cop-mat-forn" data-key="${escapeHtml(m.mat_key)}" placeholder="Assegna fornitore..." value="${escapeHtml(m.fornitore || '')}" style="width:150px;padding:3px 6px;font-size:12px" /></td>
              <td>${stBadge}</td>
              <td style="white-space:nowrap">${m.em_num ? `<span class="badge-ok">EM ${escapeHtml(m.em_num)}</span>${m.em_date ? ` ${fmtDateIt(m.em_date)}` : ''}` : (m.of_num ? `OF ${escapeHtml(m.of_num)}` : '-')}${!m.em_num && m.arrivo_previsto ? ` · ${fmtDateIt(m.arrivo_previsto)}` : ''}</td>
            </tr>
          `;
        }).join('') || '<tr><td colspan="7" class="muted-small">Nessun materiale dettagliato.</td></tr>';

        const lavEsterne = (r.lavorazioni || []).filter(w => w.origine === 'ESTERNA');
        const lavInterne = (r.lavorazioni || []).filter(w => w.origine === 'INTERNA');

        const renderLavTable = (items, isEsterna) => {
          if (!items.length) {
            return `<div class="muted-small" style="padding:4px 0">Nessuna lavorazione ${isEsterna ? 'esterna' : 'interna'}.</div>`;
          }
          const rowsHtml = items.map(w => {
            const campOrAutoCell = isEsterna
              ? (w.richiede_campione
                  ? `<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer"><input type="checkbox" class="cop-lav-camp" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" ${w.campione_inviato ? 'checked' : ''} style="width:auto;margin:0" /> ${w.campione_inviato ? 'Inviato' : 'Da inviare'}</label>`
                  : '<span class="muted-small">—</span>')
              : (w.auto_detected ? '<span class="badge-ok">⚡ Auto da ordine</span>' : '<span class="muted-small">Manuale</span>');
            const fornVal = w.fornitore_lavorante && w.fornitore_lavorante !== '-' ? w.fornitore_lavorante : '';
            const fornCell = isEsterna
              ? `<td><input type="text" class="cop-lav-forn" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" placeholder="Assegna fornitore..." value="${escapeHtml(fornVal)}" style="width:155px;padding:4px 8px;font-size:12px" /></td>`
              : '';
            return `
              <tr>
                <td><strong>${escapeHtml(fmtLavLabel(w.descrizione))}</strong></td>
                ${fornCell}
                <td>${campOrAutoCell}</td>
                <td>
                  <select class="cop-lav-stato" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" style="width:165px;padding:4px 8px;font-size:12px">
                    <option value="DA_AVVIARE" ${w.stato === 'DA_AVVIARE' ? 'selected' : ''}>Da avviare</option>
                    ${isEsterna ? `<option value="ATTESA_CAMPIONE" ${w.stato === 'ATTESA_CAMPIONE' ? 'selected' : ''}>Attesa campione</option>` : ''}
                    <option value="IN_LAVORAZIONE" ${w.stato === 'IN_LAVORAZIONE' ? 'selected' : ''}>In lavorazione</option>
                    <option value="RIENTRATO" ${w.stato === 'RIENTRATO' ? 'selected' : ''}>✅ ${isEsterna ? 'Rientrato / Pronto' : 'Eseguito / Pronto'}</option>
                  </select>
                </td>
                <td><input type="date" class="cop-lav-rientro" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" value="${escapeHtml(w.data_rientro_prevista || '')}" style="width:140px;padding:4px 8px;font-size:12px" /></td>
              </tr>
            `;
          }).join('');
          return `
            <table class="data-table" style="font-size:12px">
              <thead><tr><th>Lavorazione</th>${isEsterna ? '<th style="width:165px">Fornitore Esterno</th>' : ''}<th style="width:130px">${isEsterna ? 'Campione' : 'Rilevamento'}</th><th style="width:175px">Stato</th><th style="width:150px">${isEsterna ? 'Rientro Previsto' : 'Scadenza'}</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          `;
        };

        detTr.innerHTML = `
          <td colspan="10" style="padding:10px 14px;background:#0b1220">
            <div style="border:1px solid var(--border);border-radius:8px;padding:14px;display:grid;gap:14px;background:#0f172a">
              <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding-bottom:10px;border-bottom:1px solid var(--border)">
                <label style="font-size:12px;font-weight:600">📅 Data Posa: <input type="date" class="cop-ov-posa" value="${escapeHtml(r.data_posa || '')}" style="width:auto;padding:4px 8px;margin-left:6px" /></label>
                <input type="text" class="cop-ov-nota" placeholder="Nota preparazione posa..." value="${escapeHtml(r.nota_regia || '')}" style="flex:1;min-width:220px;padding:5px 10px" />
                <button class="btn-primary cop-save-ov" data-key="${escapeHtml(r.commessa_key)}" type="button" style="padding:6px 12px;font-size:12px">💾 Salva Data/Nota</button>
              </div>
              <div>
                <div style="font-weight:600;margin-bottom:6px;font-size:13px">📦 Materiali (${matFiltered.length})</div>
                <table class="data-table" style="font-size:12px">
                  <thead><tr><th>Codice</th><th>Prodotto</th><th>Q.tà</th><th style="width:85px">Da ordinare</th><th style="width:160px">Fornitore</th><th>Stato</th><th>OF / Arrivo</th></tr></thead>
                  <tbody>${matTableRows}</tbody>
                </table>
              </div>
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:12px">
                <div>
                  <div style="font-weight:600;margin-bottom:6px;font-size:13px">🏭 Lavorazioni Esterne (${lavEsterne.length})</div>
                  ${renderLavTable(lavEsterne, true)}
                </div>
                <div>
                  <div style="font-weight:600;margin-bottom:6px;font-size:13px">🪚 Lavorazioni Interne (${lavInterne.length})</div>
                  ${renderLavTable(lavInterne, false)}
                </div>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding-top:8px;border-top:1px solid var(--border)">
                <input type="text" class="cop-new-lav-desc" placeholder="Nuova lavorazione (es. Battiscopa a campione, Tori scale...)" style="flex:1;min-width:240px;padding:5px 10px" />
                <select class="cop-new-lav-orig" style="max-width:130px;padding:5px 8px"><option value="ESTERNA">Esterna</option><option value="INTERNA">Interna</option></select>
                <input type="text" class="cop-new-lav-forn" placeholder="Fornitore esterno (opz.)" style="max-width:190px;padding:5px 8px" />
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer"><input type="checkbox" class="cop-new-lav-camp" style="width:auto;margin:0" /> Richiede campione</label>
                <input type="date" class="cop-new-lav-rientro" title="Data rientro prevista" style="width:auto;padding:5px 8px" />
                <button class="btn-ghost cop-add-lav" data-key="${escapeHtml(r.commessa_key)}" type="button" style="padding:5px 12px;font-size:12px">➕ Aggiungi Lavorazione</button>
              </div>
            </div>
          </td>
        `;
        tbody.appendChild(detTr);
      }
      return;
    }

    if (section === 'lavorazioni_esterne' || section === 'lavorazioni_interne') {
      const isEst = section === 'lavorazioni_esterne';
      const rows = isEst ? (data.lavorazioni_esterne || []) : (data.lavorazioni_interne || []);
      if (titleEl) {
        titleEl.textContent = isEst
          ? `🏭 Lavorazioni Esterne & Campioni (${fmtNumIt(rows.length)})`
          : `🪚 Lavorazioni Interne — Graffiatura / Primer / Lamelle (${fmtNumIt(rows.length)})`;
      }
      thead.innerHTML = isEst
        ? '<tr><th>Commessa</th><th>Cliente</th><th>Data Posa</th><th>Lavorazione</th><th>Fornitore Esterno</th><th>Richiede Campione</th><th>Campione Inviato</th><th>Rientro Previsto</th><th>Stato</th></tr>'
        : '<tr><th>Commessa</th><th>Cliente</th><th>Data Posa</th><th>Lavorazione</th><th>Rilevamento</th><th>Scadenza</th><th>Stato</th></tr>';
      if (!rows.length) { tbody.innerHTML = `<tr><td colspan="${isEst ? 9 : 7}">Nessuna lavorazione ${isEst ? 'esterna' : 'interna'} aperta.</td></tr>`; return; }
      tbody.innerHTML = '';
      for (const w of rows) {
        const fornVal = w.fornitore_lavorante && w.fornitore_lavorante !== '-' ? w.fornitore_lavorante : '';
        const tr = document.createElement('tr');
        tr.innerHTML = isEst
          ? `
            <td><code>${escapeHtml(w.commessa)}</code></td>
            <td><strong>${escapeHtml(w.cliente)}</strong></td>
            <td>${escapeHtml(fmtDateIt(w.data_posa))}</td>
            <td><strong>${escapeHtml(fmtLavLabel(w.descrizione))}</strong></td>
            <td><input type="text" class="cop-lav-forn" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" placeholder="Assegna fornitore..." value="${escapeHtml(fornVal)}" style="width:160px;padding:3px 6px" /></td>
            <td>${w.richiede_campione ? '🎨 Sì' : 'No'}</td>
            <td>${w.richiede_campione ? `<input type="checkbox" class="cop-lav-camp" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" ${w.campione_inviato ? 'checked' : ''} style="width:auto" />` : '—'}</td>
            <td><input type="date" class="cop-lav-rientro" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" value="${escapeHtml(w.data_rientro_prevista || '')}" style="width:auto;padding:3px 6px" /></td>
            <td>
              <select class="cop-lav-stato" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" style="max-width:160px;padding:3px 6px">
                <option value="DA_AVVIARE" ${w.stato === 'DA_AVVIARE' ? 'selected' : ''}>Da avviare</option>
                <option value="ATTESA_CAMPIONE" ${w.stato === 'ATTESA_CAMPIONE' ? 'selected' : ''}>Attesa campione</option>
                <option value="IN_LAVORAZIONE" ${w.stato === 'IN_LAVORAZIONE' ? 'selected' : ''}>In lavorazione</option>
                <option value="RIENTRATO" ${w.stato === 'RIENTRATO' ? 'selected' : ''}>✅ Rientrato / Pronto</option>
              </select>
            </td>
          `
          : `
            <td><code>${escapeHtml(w.commessa)}</code></td>
            <td><strong>${escapeHtml(w.cliente)}</strong></td>
            <td>${escapeHtml(fmtDateIt(w.data_posa))}</td>
            <td><strong>${escapeHtml(fmtLavLabel(w.descrizione))}</strong></td>
            <td>${w.auto_detected ? '<span class="badge-ok">⚡ Auto da ordine</span>' : '<span class="muted-small">Manuale</span>'}</td>
            <td><input type="date" class="cop-lav-rientro" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" value="${escapeHtml(w.data_rientro_prevista || '')}" style="width:auto;padding:3px 6px" /></td>
            <td>
              <select class="cop-lav-stato" data-id="${escapeHtml(w.id)}" data-custom="${w.is_custom ? '1' : '0'}" style="max-width:160px;padding:3px 6px">
                <option value="DA_AVVIARE" ${w.stato === 'DA_AVVIARE' ? 'selected' : ''}>Da avviare</option>
                <option value="IN_LAVORAZIONE" ${w.stato === 'IN_LAVORAZIONE' ? 'selected' : ''}>In lavorazione</option>
                <option value="RIENTRATO" ${w.stato === 'RIENTRATO' ? 'selected' : ''}>✅ Eseguito / Pronto</option>
              </select>
            </td>
          `;
        tbody.appendChild(tr);
      }
      return;
    }

    if (section === 'of_ritardo') {
      const rows = data.of_ritardo || [];
      if (titleEl) titleEl.textContent = `⏰ OF in Ritardo (${fmtNumIt(s.of_ritardo)}) / In Arrivo (${fmtNumIt(s.of_in_arrivo)}) — Tot. ${fmtNumIt(rows.length)}`;
      thead.innerHTML = '<tr><th>OF N.</th><th>Data OF</th><th>Consegna Prevista</th><th>Ritardo</th><th>Fornitore</th><th>Riferimento</th><th>Importo</th><th>Stato</th><th>Azioni</th></tr>';
      if (!rows.length) { tbody.innerHTML = '<tr><td colspan="9">Nessun OF in ritardo o in arrivo.</td></tr>'; return; }
      tbody.innerHTML = '';
      for (const r of rows) {
        const tr = document.createElement('tr');
        const link = r.giobby_url ? `<a href="${escapeHtml(r.giobby_url)}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline">OF ${escapeHtml(r.doc_number)} ↗</a>` : `OF ${escapeHtml(r.doc_number)}`;
        tr.innerHTML = `
          <td><strong>${link}</strong></td>
          <td>${escapeHtml(fmtDateIt(r.doc_date))}</td>
          <td>${escapeHtml(fmtDateIt(r.expected_date))}</td>
          <td class="${r.delay_days > 0 ? 'neg' : 'badge-warn'}"><strong>${r.delay_days > 0 ? `+${r.delay_days} gg` : `${r.delay_days} gg`}</strong></td>
          <td><strong>${escapeHtml(r.fornitore)}</strong></td>
          <td>${escapeHtml(r.riferimento)}</td>
          <td>${fmtEur(r.importo)}</td>
          <td><span class="${r.delay_days > 0 ? 'badge-err' : 'badge-warn'}">${escapeHtml(r.stato)}</span></td>
          <td><button class="btn-ghost cop-excl-of" data-doc="${escapeHtml(r.doc_number)}" title="Elimina OF da tutto il Cruscotto Operativo" type="button" style="padding:3px 8px;font-size:12px">🗑️</button></td>
        `;
        tbody.appendChild(tr);
      }
      return;
    }

    if (section === 'lavorazioni') {
      if (titleEl) titleEl.textContent = `🔧 Lavorazioni da Fare (${(data.lavorazioni_pending || []).length})`;
      thead.innerHTML = '<tr><th>Commessa</th><th>Cliente</th><th>Agente</th><th>Scadenza</th><th>Lavorazione</th><th>Obbligatoria</th><th>Stato</th></tr>';
      const rows = data.lavorazioni_pending || [];
      if (!rows.length) { tbody.innerHTML = '<tr><td colspan="7">Nessuna lavorazione pendente.</td></tr>'; return; }
      tbody.innerHTML = '';
      for (const r of rows) {
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td><code>${escapeHtml(r.commessa)}</code></td>
          <td><strong>${escapeHtml(r.cliente)}</strong></td>
          <td>${escapeHtml(r.agente)}</td>
          <td>${escapeHtml(r.deadline || '-')}</td>
          <td><strong>${escapeHtml(r.lavorazione)}</strong></td>
          <td>${r.obbligatoria ? '✅ Sì' : 'Opzionale'}</td>
          <td><span class="badge-warn">${escapeHtml(r.stato)}</span></td>
        `;
        tbody.appendChild(tr);
      }
      return;
    }

    if (section === 'commesse') {
      if (titleEl) titleEl.textContent = `📋 Riepilogo Commesse Operative (${(data.commesse_operative || []).length})`;
      thead.innerHTML = '<tr><th>Commessa</th><th>Cliente</th><th>Agente</th><th>Città</th><th>Scadenza</th><th>Da Ordinare</th><th>In Ritardo</th><th>Pronti</th><th>Lavorazioni</th></tr>';
      const rows = data.commesse_operative || [];
      if (!rows.length) { tbody.innerHTML = '<tr><td colspan="9">Nessuna commessa trovata.</td></tr>'; return; }
      tbody.innerHTML = '';
      for (const r of rows) {
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td><code>${escapeHtml(r.commessa)}</code></td>
          <td><strong>${escapeHtml(r.cliente)}</strong></td>
          <td>${escapeHtml(r.agente)}</td>
          <td>${escapeHtml(r.citta || '-')}</td>
          <td>${escapeHtml(r.deadline || '-')}</td>
          <td class="${r.da_ordinare > 0 ? 'neg' : ''}"><strong>${r.da_ordinare}</strong></td>
          <td class="${r.in_ritardo > 0 ? 'neg' : ''}"><strong>${r.in_ritardo}</strong></td>
          <td class="pos">${r.pronti}</td>
          <td>${r.lavorazioni_pending}</td>
        `;
        tbody.appendChild(tr);
      }
      return;
    }

    // Default: da_ordinare
    if (titleEl) titleEl.textContent = `🛒 Prodotti da Ordinare (${(data.da_ordinare || []).length})`;
    thead.innerHTML = '<tr><th>Commessa</th><th>Cliente</th><th>Scadenza</th><th>Codice</th><th>Prodotto</th><th>Q.tà</th><th>Fornitore</th><th>Stato</th></tr>';
    const rows = data.da_ordinare || [];
    if (!rows.length) { tbody.innerHTML = '<tr><td colspan="8">Nessun prodotto da ordinare!</td></tr>'; return; }
    tbody.innerHTML = '';
    for (const r of rows) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><code>${escapeHtml(r.commessa)}</code></td>
        <td><strong>${escapeHtml(r.cliente)}</strong></td>
        <td>${escapeHtml(r.deadline || '-')}</td>
        <td><code>${escapeHtml(r.codice)}</code></td>
        <td>${escapeHtml(r.descrizione)}</td>
        <td><strong>${r.qty}</strong> ${escapeHtml(r.um)}</td>
        <td>${escapeHtml(r.fornitore)}</td>
        <td><span class="badge-err">${escapeHtml(r.stato)}</span></td>
      `;
      tbody.appendChild(tr);
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

$('#cop-refresh')?.addEventListener('click', loadCruscottoOperativo);
$('#cop-section')?.addEventListener('change', loadCruscottoOperativo);
$('#cop-year')?.addEventListener('change', loadCruscottoOperativo);
$('#cop-add-other-btn')?.addEventListener('click', async () => {
  const inp = $('#cop-add-other');
  const val = inp?.value.trim() || '';
  if (!val) return alert('Inserisci codice commessa o nome cliente di altro anno.');
  try {
    const res = await api('/api/hub/cruscotto-operativo/include', {
      method: 'POST',
      body: JSON.stringify({ query: val })
    });
    if (inp) inp.value = '';
    alert(`Aggiunta nell'elenco: ${(res.added || []).join(', ') || 'già presente'}`);
    await loadCruscottoOperativo();
  } catch (err) {
    alert(err.message);
  }
});
$('#cop-tbody')?.addEventListener('click', async (e) => {
  const exclOf = e.target.closest('.cop-excl-of');
  if (exclOf) {
    const docNum = exclOf.dataset.doc || '';
    if (!docNum) return;
    await api('/api/hub/cruscotto-operativo/exclude-of', {
      method: 'POST',
      body: JSON.stringify({ doc_number: docNum })
    });
    await loadCruscottoOperativo();
    return;
  }
  const tog = e.target.closest('.cop-toggle-det');
  if (tog) {
    const row = document.getElementById(`cop-det-${tog.dataset.key}`);
    if (row) row.classList.toggle('hidden');
    return;
  }
  const readyBtn = e.target.closest('.cop-toggle-ready');
  if (readyBtn) {
    const pronto_posa = readyBtn.dataset.ready !== '1';
    await api('/api/hub/cruscotto-operativo/posa-override', {
      method: 'POST',
      body: JSON.stringify({ commessa_key: readyBtn.dataset.key, pronto_posa })
    });
    await loadCruscottoOperativo();
    return;
  }
  const saveOv = e.target.closest('.cop-save-ov');
  if (saveOv) {
    const box = saveOv.closest('td');
    const data_posa = box?.querySelector('.cop-ov-posa')?.value || '';
    const nota_regia = box?.querySelector('.cop-ov-nota')?.value || '';
    await api('/api/hub/cruscotto-operativo/posa-override', {
      method: 'POST',
      body: JSON.stringify({ commessa_key: saveOv.dataset.key, data_posa, nota_regia })
    });
    await loadCruscottoOperativo();
    return;
  }
  const addLav = e.target.closest('.cop-add-lav');
  if (addLav) {
    const box = addLav.closest('div');
    const descrizione = box?.querySelector('.cop-new-lav-desc')?.value.trim() || '';
    if (!descrizione) return alert('Inserisci la descrizione della lavorazione.');
    const origine = box?.querySelector('.cop-new-lav-orig')?.value || 'ESTERNA';
    const fornitore_lavorante = box?.querySelector('.cop-new-lav-forn')?.value.trim() || '';
    const richiede_campione = Boolean(box?.querySelector('.cop-new-lav-camp')?.checked);
    const data_rientro_prevista = box?.querySelector('.cop-new-lav-rientro')?.value || '';
    await api('/api/hub/cruscotto-operativo/lavorazione', {
      method: 'POST',
      body: JSON.stringify({ commessa_key: addLav.dataset.key, descrizione, origine, fornitore_lavorante, richiede_campione, data_rientro_prevista })
    });
    await loadCruscottoOperativo();
  }
});
$('#cop-tbody')?.addEventListener('change', async (e) => {
  const matEl = e.target.closest('.cop-mat-ord, .cop-mat-forn');
  if (matEl) {
    const payload = { mat_key: matEl.dataset.key };
    if (matEl.classList.contains('cop-mat-ord')) payload.da_ordinare = matEl.checked;
    if (matEl.classList.contains('cop-mat-forn')) payload.fornitore = matEl.value.trim();
    await api('/api/hub/cruscotto-operativo/material-override', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    await loadCruscottoOperativo();
    return;
  }
  const el = e.target.closest('.cop-lav-camp, .cop-lav-stato, .cop-lav-rientro, .cop-lav-forn');
  if (!el) return;
  const payload = { id: el.dataset.id, is_custom: el.dataset.custom === '1' };
  if (el.classList.contains('cop-lav-camp')) payload.campione_inviato = el.checked;
  if (el.classList.contains('cop-lav-stato')) payload.stato = el.value;
  if (el.classList.contains('cop-lav-rientro')) payload.data_rientro_prevista = el.value;
  if (el.classList.contains('cop-lav-forn')) payload.fornitore_lavorante = el.value.trim();
  await api('/api/hub/cruscotto-operativo/lavorazione', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  await loadCruscottoOperativo();
});
let copTimer = null;
$('#cop-search')?.addEventListener('input', () => {
  clearTimeout(copTimer);
  copTimer = setTimeout(loadCruscottoOperativo, 300);
});
$('#cop-export-xlsx')?.addEventListener('click', async () => {
  const q = $('#cop-search')?.value.trim() || '';
  const section = $('#cop-section')?.value || 'regia_pose';
  const year = $('#cop-year')?.value || '2026';
  try {
    await downloadCsvWithAuth(
      `/api/hub/cruscotto-operativo/export.xlsx?q=${encodeURIComponent(q)}&section=${encodeURIComponent(section)}&year=${encodeURIComponent(year)}`,
      `cruscotto_${section}_${new Date().toISOString().slice(0, 10)}.xlsx`
    );
  } catch (err) {
    alert(err.message);
  }
});

// ==========================================
// TICKET INTERNI (MAGAZZINO / AMM / COMM)
// ==========================================
let tckCache = [];
let tckSelectedId = null;
let tckRepartiCache = null;

function buildRepartoOptgroupsHtml(reparti, prefix = '') {
  if (!reparti?.gruppi) return '';
  return reparti.gruppi.map(g => `
    <optgroup label="${escapeHtml(g.icon)} ${escapeHtml(g.macro)}">
      ${g.membri.map(m => `<option value="${escapeHtml(m.value)}">${escapeHtml(prefix + m.short)}</option>`).join('')}
    </optgroup>
  `).join('');
}

function populateTicketRepartiUI(reparti) {
  if (!reparti?.gruppi) return;
  tckRepartiCache = reparti;

  const filterEl = $('#tck-filter-reparto');
  if (filterEl) {
    const prev = filterEl.value || 'TUTTI';
    filterEl.innerHTML = `
      <option value="TUTTI">Tutti i reparti</option>
      ${reparti.gruppi.map(g => `<option value="${escapeHtml(g.macro)}">${escapeHtml(g.icon)} Tutto ${escapeHtml(g.macro)}</option>`).join('')}
      ${buildRepartoOptgroupsHtml(reparti)}
    `;
    if ([...filterEl.options].some(o => o.value === prev)) filterEl.value = prev;
  }

  const mittEl = $('#tck-mittente');
  if (mittEl) {
    const prev = mittEl.value;
    mittEl.innerHTML = buildRepartoOptgroupsHtml(reparti);
    if (prev && [...mittEl.options].some(o => o.value === prev)) {
      mittEl.value = prev;
    } else if (state.user?.user) {
      const meParts = String(state.user.user || '').trim().toLowerCase().split(/\s+/);
      const match = [...mittEl.options].find(o => meParts.some(p => p && o.value.toLowerCase().includes(p)));
      mittEl.value = match ? match.value : 'Amministrazione - Cinzia';
    } else {
      mittEl.value = 'Amministrazione - Cinzia';
    }
  }

  const destEl = $('#tck-destinatario');
  if (destEl) {
    const prev = destEl.value;
    destEl.innerHTML = buildRepartoOptgroupsHtml(reparti);
    if (prev && [...destEl.options].some(o => o.value === prev)) {
      destEl.value = prev;
    } else {
      destEl.value = 'Magazzino - Pietro';
    }
  }

  const replyEl = $('#tck-reply-reparto');
  if (replyEl) {
    const prev = replyEl.value;
    replyEl.innerHTML = buildRepartoOptgroupsHtml(reparti, 'Come: ');
    if (prev && [...replyEl.options].some(o => o.value === prev)) {
      replyEl.value = prev;
    } else if (mittEl?.value) {
      replyEl.value = mittEl.value;
    }
  }

  const chipsEl = $('#tck-mention-chips');
  if (chipsEl) {
    const allMembri = reparti.gruppi.flatMap(g => g.membri);
    chipsEl.innerHTML = allMembri.map(m =>
      `<button type="button" class="btn-chip tck-mention-btn" data-mention="@${escapeHtml(m.short)}">@${escapeHtml(m.short)}</button>`
    ).join('');
    chipsEl.querySelectorAll('.tck-mention-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const input = $('#tck-msg-input');
        if (!input) return;
        const mention = btn.dataset.mention || '';
        input.value = `${input.value ? input.value + ' ' : ''}${mention} `;
        input.focus();
      });
    });
  }
}

function ticketStatusBadgeClass(stato) {
  if (stato === 'Risolto' || stato === 'Chiuso') return 'badge-ok';
  if (stato === 'In Lavorazione' || stato === 'In Attesa') return 'badge-warn';
  return 'badge-err';
}

function ticketPriorityBadge(prio) {
  if (prio === 'Urgente') return '<span class="badge-err">Urgente</span>';
  if (prio === 'Alta') return '<span class="badge-warn">Alta</span>';
  return `<span class="badge-muted">${escapeHtml(prio || 'Normale')}</span>`;
}

function updateTicketsNavBadge(stats) {
  const count = Number(stats?.attivi || 0);
  for (const id of ['#tickets-nav-badge', '#tickets-mobile-badge']) {
    const badge = $(id);
    if (!badge) continue;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count <= 0);
  }
  try {
    if (count > 0 && typeof navigator.setAppBadge === 'function') {
      navigator.setAppBadge(count).catch(() => {});
    } else if (count <= 0 && typeof navigator.clearAppBadge === 'function') {
      navigator.clearAppBadge().catch(() => {});
    }
  } catch {}
}

let tckAudioCtx = null;
function unlockTicketAudio() {
  try {
    if (!tckAudioCtx && (window.AudioContext || window.webkitAudioContext)) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      tckAudioCtx = new Ctx();
    }
    if (tckAudioCtx && tckAudioCtx.state === 'suspended') {
      tckAudioCtx.resume().catch(() => {});
    }
  } catch {}
}
window.addEventListener('click', unlockTicketAudio, { passive: true });
window.addEventListener('keydown', unlockTicketAudio, { passive: true });

function playTicketNotificationSound() {
  try {
    if (!tckAudioCtx || tckAudioCtx.state !== 'running') return;
    const now = tckAudioCtx.currentTime;
    const tones = [
      { freq: 880, start: 0, dur: 0.09 },
      { freq: 1174.66, start: 0.11, dur: 0.14 }
    ];
    for (const t of tones) {
      const osc = tckAudioCtx.createOscillator();
      const gain = tckAudioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(t.freq, now + t.start);
      gain.gain.setValueAtTime(0.001, now + t.start);
      gain.gain.exponentialRampToValueAtTime(0.12, now + t.start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + t.start + t.dur);
      osc.connect(gain);
      gain.connect(tckAudioCtx.destination);
      osc.start(now + t.start);
      osc.stop(now + t.start + t.dur + 0.02);
    }
  } catch {}
}

let tckSnapshotReady = false;
const tckKnownState = new Map();
let tckPollTimer = null;

function syncTicketSnapshot(tickets, notify = false) {
  const me = String(state.user?.user || '').trim().toLowerCase();
  const incoming = [];
  for (const t of tickets || []) {
    const key = `${t.updated_at || ''}|${t.messaggi_count || 0}`;
    const prev = tckKnownState.get(t.id);
    if (notify && tckSnapshotReady && prev !== key) {
      const lastAuthor = String(t.ultimo_messaggio?.autore || t.created_by || '').trim().toLowerCase();
      if (!me || lastAuthor !== me) {
        incoming.push(t);
      }
    }
    tckKnownState.set(t.id, key);
  }
  tckSnapshotReady = true;

  if (incoming.length > 0) {
    playTicketNotificationSound();
    if ('Notification' in window && Notification.permission === 'granted') {
      const first = incoming[0];
      const title = incoming.length === 1
        ? `Ticket: ${first.oggetto}`
        : `${incoming.length} nuovi aggiornamenti Ticket`;
      const body = first.ultimo_messaggio?.testo
        ? `${first.ultimo_messaggio.autore}: ${first.ultimo_messaggio.testo}`
        : `${first.reparto_mittente} → ${first.reparto_destinatario}`;
      try {
        const n = new Notification(title, {
          body: body.slice(0, 120),
          icon: '/icon-parquet-romagna.jpg',
          tag: 'hub-ai-tickets'
        });
        n.onclick = () => {
          window.focus();
          switchView('tickets');
          n.close();
        };
      } catch {}
    }
  }
}

async function pollTicketsInBackground() {
  if (!state.user) return;
  try {
    const data = await api('/api/hub/tickets?stato=ATTIVI&reparto=TUTTI&q=');
    updateTicketsNavBadge(data.stats);
    syncTicketSnapshot(data.tickets || [], true);
    if (state.activeView === 'tickets') {
      const stato = $('#tck-filter-stato')?.value || 'ATTIVI';
      const reparto = $('#tck-filter-reparto')?.value || 'TUTTI';
      const q = $('#tck-search')?.value.trim() || '';
      if (stato === 'ATTIVI' && reparto === 'TUTTI' && !q) {
        tckCache = data.tickets || [];
        renderTicketsSummary(data.stats, data.storage);
        renderTicketsList();
        const selected = tckCache.find(t => t.id === tckSelectedId);
        if (selected) renderTicketDetail(selected);
      }
    }
  } catch {}
}

function syncNotifButton() {
  const btn = $('#btn-enable-notifs');
  if (!btn) return;
  const shouldShow = 'Notification' in window && Notification.permission === 'default';
  btn.classList.toggle('hidden', !shouldShow);
}

syncNotifButton();
$('#btn-enable-notifs')?.addEventListener('click', async () => {
  if (!('Notification' in window)) return;
  const perm = await Notification.requestPermission().catch(() => 'denied');
  syncNotifButton();
  if (perm === 'granted') playTicketNotificationSound();
});

function startTicketPolling() {
  if (tckPollTimer) clearInterval(tckPollTimer);
  pollTicketsInBackground();
  tckPollTimer = setInterval(() => {
    if (!document.hidden) pollTicketsInBackground();
  }, 45000);
}

function renderTicketsSummary(stats, storage) {
  const box = $('#tck-summary');
  if (!box || !stats) return;
  const warn = storage && !storage.durable
    ? `<div class="kpi-card" style="grid-column:1/-1;border:1px solid var(--warn);color:var(--warn)">⚠️ Salvataggio temporaneo: database condiviso non raggiungibile${storage.pending ? ` (${storage.pending} operazioni in attesa di sincronizzazione)` : ''}. I ticket potrebbero andare persi o non essere visibili agli altri utenti finché non torna disponibile.</div>`
    : '';
  const rep = stats.by_reparto || {};
  box.innerHTML = `
    ${warn}
    <div class="kpi-card"><div class="kpi-label">Ticket Attivi</div><div class="kpi-value">${stats.attivi || 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">Urgenti / Alta</div><div class="kpi-value" style="color:var(--warn)">${stats.urgenti || 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">📦 Verso Magazzino</div><div class="kpi-value">${rep.Magazzino || 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">💶 Verso Amministrazione</div><div class="kpi-value">${rep.Amministrazione || 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">💼 Verso Commerciale</div><div class="kpi-value">${rep.Commerciale || 0}</div></div>
  `;
}

function renderTicketsList() {
  const listEl = $('#tck-list');
  if (!listEl) return;
  if (!tckCache.length) {
    listEl.innerHTML = '<div class="muted" style="padding:18px;text-align:center">Nessun ticket trovato per i filtri selezionati.</div>';
    return;
  }
  listEl.innerHTML = '';
  for (const t of tckCache) {
    const div = document.createElement('div');
    div.className = `ticket-item${t.id === tckSelectedId ? ' active' : ''}`;
    const refTag = [t.commessa_codice, t.cantiere_nome].filter(Boolean).join(' · ');
    const when = (t.updated_at || t.created_at || '').slice(0, 16).replace('T', ' ');
    div.innerHTML = `
      <div class="ticket-item-top">
        <code>${escapeHtml(t.id)}</code>
        <div style="display:flex;gap:4px;align-items:center">
          ${ticketPriorityBadge(t.priorita)}
          <span class="${ticketStatusBadgeClass(t.stato)}">${escapeHtml(t.stato)}</span>
        </div>
      </div>
      <div class="ticket-item-title">${escapeHtml(t.oggetto)}</div>
      <div class="ticket-item-meta">
        <span>${escapeHtml(t.reparto_mittente)} → <strong>${escapeHtml(t.reparto_destinatario)}</strong></span>
        ${refTag ? `<span>📌 ${escapeHtml(refTag)}</span>` : ''}
        <span>💬 ${t.messaggi_count || 0}</span>
        <span>${escapeHtml(when)}</span>
      </div>
    `;
    div.addEventListener('click', () => {
      tckSelectedId = t.id;
      $('#view-tickets')?.classList.add('tck-mobile-chat-open');
      renderTicketsList();
      renderTicketDetail(t);
    });
    listEl.appendChild(div);
  }
}

function renderTicketDetail(t) {
  const emptyEl = $('#tck-detail-empty');
  const wrapEl = $('#tck-detail-wrap');
  const headEl = $('#tck-detail-header');
  const msgsEl = $('#tck-messages');
  if (!t || !wrapEl) {
    emptyEl?.classList.remove('hidden');
    wrapEl?.classList.add('hidden');
    return;
  }
  emptyEl?.classList.add('hidden');
  wrapEl.classList.remove('hidden');

  const refTag = [t.commessa_codice ? `Commessa ${t.commessa_codice}` : '', t.cantiere_nome].filter(Boolean).join(' — ');
  headEl.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">
      <div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <code>${escapeHtml(t.id)}</code>
          ${ticketPriorityBadge(t.priorita)}
          <span class="${ticketStatusBadgeClass(t.stato)}">${escapeHtml(t.stato)}</span>
          ${refTag ? `<span class="badge-muted">📌 ${escapeHtml(refTag)}</span>` : ''}
        </div>
        <h3 style="margin:6px 0 2px 0">${escapeHtml(t.oggetto)}</h3>
        <div class="muted-small">
          Da <strong>${escapeHtml(t.reparto_mittente)}</strong> (${escapeHtml(t.created_by)}) → A <strong>${escapeHtml(t.reparto_destinatario)}</strong>
          ${t.assigned_to ? ` · In carico a: <strong>${escapeHtml(t.assigned_to)}</strong>` : ''}
        </div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <button id="tck-btn-claim" class="btn-ghost" type="button">✋ Prendi in carico</button>
        <select id="tck-status-select" style="max-width:150px">
          ${['Aperto', 'In Lavorazione', 'In Attesa', 'Risolto', 'Chiuso']
            .map(s => `<option value="${s}"${s === t.stato ? ' selected' : ''}>${s}</option>`)
            .join('')}
        </select>
        <button id="tck-btn-resolve" class="btn-primary" type="button">✅ Risolvi</button>
      </div>
    </div>
  `;

  $('#tck-btn-claim')?.addEventListener('click', async () => {
    const myName = state.user?.user || 'Operatore';
    await patchSelectedTicket(t.id, { stato: 'In Lavorazione', assigned_to: myName });
  });
  $('#tck-status-select')?.addEventListener('change', async (e) => {
    await patchSelectedTicket(t.id, { stato: e.target.value });
  });
  $('#tck-btn-resolve')?.addEventListener('click', async () => {
    const esito = prompt('Esito / nota di chiusura (opzionale):', t.esito || '') ?? '';
    await patchSelectedTicket(t.id, { stato: 'Risolto', esito });
  });

  msgsEl.innerHTML = '';
  for (const m of t.messaggi || []) {
    const row = document.createElement('div');
    const isMine = m.tipo !== 'sistema' && state.user?.user && String(m.autore || '').toLowerCase() === String(state.user.user).toLowerCase();
    row.className = `tck-msg${m.tipo === 'sistema' ? ' sistema' : ''}${isMine ? ' mine' : ''}`;
    const time = (m.created_at || '').slice(0, 16).replace('T', ' ');
    if (m.tipo === 'sistema') {
      row.innerHTML = `<div>⚙️ <strong>${escapeHtml(m.autore)}</strong>: ${escapeHtml(m.testo)} <span class="muted-small">(${escapeHtml(time)})</span></div>`;
    } else {
      row.innerHTML = `
        <div class="tck-msg-head">
          <span><strong>${escapeHtml(m.autore)}</strong> ${m.reparto ? `· ${escapeHtml(m.reparto)}` : ''}</span>
          <span>${escapeHtml(time)}</span>
        </div>
        <div class="tck-msg-body">${escapeHtml(m.testo)}</div>
      `;
    }
    msgsEl.appendChild(row);
  }
  msgsEl.scrollTop = msgsEl.scrollHeight;
}

async function patchSelectedTicket(id, patch) {
  try {
    const data = await api(`/api/hub/tickets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
    tckSelectedId = data.ticket?.id || id;
    await loadTicketsView();
  } catch (err) {
    alert(err.message);
  }
}

async function loadTicketsView() {
  const stato = $('#tck-filter-stato')?.value || 'ATTIVI';
  const reparto = $('#tck-filter-reparto')?.value || 'TUTTI';
  const q = $('#tck-search')?.value.trim() || '';
  try {
    const data = await api(`/api/hub/tickets?stato=${encodeURIComponent(stato)}&reparto=${encodeURIComponent(reparto)}&q=${encodeURIComponent(q)}`);
    if (data.reparti) populateTicketRepartiUI(data.reparti);
    tckCache = data.tickets || [];
    updateTicketsNavBadge(data.stats);
    syncTicketSnapshot(tckCache, false);
    renderTicketsSummary(data.stats, data.storage);
    renderTicketsList();
    const selected = tckCache.find(t => t.id === tckSelectedId) || tckCache[0] || null;
    tckSelectedId = selected ? selected.id : null;
    renderTicketDetail(selected);
  } catch (err) {
    const listEl = $('#tck-list');
    if (listEl) listEl.innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
}

$('#tck-toggle-new')?.addEventListener('click', () => {
  $('#tck-new-card')?.classList.toggle('hidden');
});
$('#tck-new-close')?.addEventListener('click', () => {
  $('#tck-new-card')?.classList.add('hidden');
});
$('#tck-refresh')?.addEventListener('click', loadTicketsView);
$('#tck-filter-reparto')?.addEventListener('change', loadTicketsView);
$('#tck-filter-stato')?.addEventListener('change', loadTicketsView);
let tckTimer = null;
$('#tck-search')?.addEventListener('input', () => {
  clearTimeout(tckTimer);
  tckTimer = setTimeout(loadTicketsView, 300);
});

$('#tck-new-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await api('/api/hub/tickets', {
      method: 'POST',
      body: JSON.stringify({
        oggetto: $('#tck-oggetto').value,
        reparto_mittente: $('#tck-mittente').value,
        reparto_destinatario: $('#tck-destinatario').value,
        priorita: $('#tck-priorita').value,
        commessa_codice: $('#tck-commessa').value,
        cantiere_nome: $('#tck-cantiere').value,
        messaggio: $('#tck-messaggio').value
      })
    });
    e.target.reset();
    $('#tck-new-card')?.classList.add('hidden');
    tckSelectedId = data.ticket?.id || null;
    await loadTicketsView();
  } catch (err) {
    alert(err.message);
  }
});

$('#tck-msg-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!tckSelectedId) return;
  const input = $('#tck-msg-input');
  const testo = input?.value.trim();
  if (!testo) return;
  try {
    await api(`/api/hub/tickets/${encodeURIComponent(tckSelectedId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        testo,
        reparto: $('#tck-reply-reparto')?.value || 'Commerciale'
      })
    });
    input.value = '';
    await loadTicketsView();
  } catch (err) {
    alert(err.message);
  }
});

// ============================================================================
// PERSONALIZZAZIONE DASHBOARD PER UTENTE
// ============================================================================

const DASHBOARD_VIEWS = [
  { id: 'ai', label: '🤖 Assistente AI' },
  { id: 'marginalita', label: '📊 Marginalità & Cash Flow' },
  { id: 'genesy-stats', label: '📈 Statistiche Genesy' },
  { id: 'gestione-commesse', label: '📋 Gestione Commesse' },
  { id: 'calendario-pose', label: '📅 Calendario Pose' },
  { id: 'rapportini', label: '🛠️ Rapportini & Listini Posa' },
  { id: 'scadenze', label: '🛡️ Scadenze & Sicurezza' },
  { id: 'storico-ai', label: '💶 Fatturazione & Storico AI' },
  { id: 'inventario', label: '📦 Inventario Bilancio' },
  { id: 'bilancio-commesse', label: '⚖️ Bilancio & Competenza' },
  { id: 'commercialista-rimanenze', label: '📋 Rimanenze Commercialista' },
  { id: 'magazzino-listini', label: '🏷️ Magazzino & Listini' },
  { id: 'ciclo-commessa', label: '🔄 Ciclo Commessa' },
  { id: 'cruscotto-op', label: '🚦 Cruscotto Operativo' },
  { id: 'tickets', label: '🎫 Ticket Interni' }
];

const DASHBOARD_PRESETS = {
  full: {
    visibleViews: DASHBOARD_VIEWS.map(v => v.id),
    viewOrder: DASHBOARD_VIEWS.map(v => v.id),
    defaultView: 'ai',
    showKpiBar: true,
    showQuickPrompts: true,
    showSavedQueries: true,
    showExplorer: true
  },
  operativo: {
    visibleViews: ['calendario-pose', 'rapportini', 'scadenze', 'cruscotto-op', 'tickets', 'ai'],
    viewOrder: ['calendario-pose', 'rapportini', 'scadenze', 'cruscotto-op', 'tickets', 'ai', 'ciclo-commessa', 'marginalita', 'genesy-stats', 'storico-ai', 'inventario', 'magazzino-listini'],
    defaultView: 'calendario-pose',
    showKpiBar: true,
    showQuickPrompts: true,
    showSavedQueries: false,
    showExplorer: true
  },
  commerciale: {
    visibleViews: ['ai', 'ciclo-commessa', 'cruscotto-op', 'genesy-stats', 'gestione-commesse', 'calendario-pose', 'tickets'],
    viewOrder: ['ai', 'ciclo-commessa', 'cruscotto-op', 'genesy-stats', 'gestione-commesse', 'calendario-pose', 'tickets', 'marginalita', 'rapportini', 'scadenze', 'storico-ai', 'inventario', 'magazzino-listini'],
    defaultView: 'ai',
    showKpiBar: true,
    showQuickPrompts: true,
    showSavedQueries: true,
    showExplorer: true
  },
  amministrazione: {
    visibleViews: ['marginalita', 'storico-ai', 'inventario', 'magazzino-listini', 'genesy-stats', 'tickets', 'ai'],
    viewOrder: ['marginalita', 'storico-ai', 'inventario', 'magazzino-listini', 'genesy-stats', 'tickets', 'ai', 'ciclo-commessa', 'cruscotto-op', 'calendario-pose', 'rapportini', 'scadenze'],
    defaultView: 'marginalita',
    showKpiBar: true,
    showQuickPrompts: false,
    showSavedQueries: true,
    showExplorer: true
  }
};

function getDashboardPrefsStorageKey(user) {
  const role = String(user?.role || 'USER').toUpperCase();
  const name = String(user?.user || 'default');
  return `hub_ai_dashboard_prefs_v1:${role}:${name}`;
}

function normalizeDashboardPrefs(raw) {
  const validIds = new Set(DASHBOARD_VIEWS.map(v => v.id));
  const baseOrder = DASHBOARD_VIEWS.map(v => v.id);

  let viewOrder = Array.isArray(raw?.viewOrder)
    ? raw.viewOrder.filter(id => validIds.has(id))
    : [];
  for (const id of baseOrder) {
    if (!viewOrder.includes(id)) viewOrder.push(id);
  }

  let visibleViews = Array.isArray(raw?.visibleViews)
    ? raw.visibleViews.filter(id => validIds.has(id))
    : [...baseOrder];
  if (visibleViews.length === 0) {
    visibleViews = [viewOrder[0] || 'ai'];
  }

  let defaultView = validIds.has(raw?.defaultView) ? raw.defaultView : visibleViews[0];
  if (!visibleViews.includes(defaultView)) {
    defaultView = visibleViews[0];
  }

  return {
    visibleViews,
    viewOrder,
    defaultView,
    showKpiBar: raw?.showKpiBar !== false,
    showQuickPrompts: raw?.showQuickPrompts !== false,
    showSavedQueries: raw?.showSavedQueries !== false,
    showExplorer: raw?.showExplorer !== false
  };
}

let currentDashboardPrefs = normalizeDashboardPrefs(DASHBOARD_PRESETS.full);
let draftDashboardPrefs = null;

async function loadDashboardPrefs(user) {
  const key = getDashboardPrefsStorageKey(user);
  let localPrefs = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) localPrefs = JSON.parse(raw);
  } catch {}

  try {
    const res = await api('/api/hub/dashboard-prefs');
    if (res?.ok && res.prefs) {
      const normalized = normalizeDashboardPrefs(res.prefs);
      try { localStorage.setItem(key, JSON.stringify(normalized)); } catch {}
      currentDashboardPrefs = normalized;
      return normalized;
    }
  } catch {}

  currentDashboardPrefs = normalizeDashboardPrefs(localPrefs || DASHBOARD_PRESETS.full);
  return currentDashboardPrefs;
}

async function saveDashboardPrefs(prefs) {
  const normalized = normalizeDashboardPrefs(prefs);
  currentDashboardPrefs = normalized;
  const key = getDashboardPrefsStorageKey(state.user);
  try {
    localStorage.setItem(key, JSON.stringify(normalized));
  } catch {}

  try {
    await api('/api/hub/dashboard-prefs', {
      method: 'POST',
      body: JSON.stringify({ prefs: normalized })
    });
  } catch {}
  return normalized;
}

function applyDashboardPrefs(prefs, { switchToDefault = false } = {}) {
  const p = normalizeDashboardPrefs(prefs);
  currentDashboardPrefs = p;

  const nav = document.querySelector('.view-nav');
  const allowedSet = Array.isArray(state.user?.allowedViews) ? new Set(state.user.allowedViews) : null;
  const effectiveVisible = allowedSet ? p.visibleViews.filter(v => allowedSet.has(v)) : p.visibleViews;
  if (nav) {
    const visibleSet = new Set(effectiveVisible);
    nav.querySelectorAll('.view-btn').forEach(btn => {
      btn.classList.toggle('hidden', !visibleSet.has(btn.dataset.view));
    });
    initDepartmentTabs();
    nav.querySelectorAll('.dept-group').forEach(grp => {
      const hasVisible = Array.from(grp.querySelectorAll('.view-btn')).some(b => !b.classList.contains('hidden'));
      grp.classList.toggle('hidden', !hasVisible);
      const tab = nav.querySelector(`.dept-tab[data-dept="${grp.dataset.dept}"]`);
      if (tab) tab.classList.toggle('hidden', !hasVisible);
    });
    activateDepartmentForView(state.activeView || effectiveVisible[0] || 'ai');
  }

  $('#kpi-bar')?.classList.toggle('hidden', !p.showKpiBar);
  document.querySelector('.quick-prompts')?.classList.toggle('hidden', !p.showQuickPrompts);
  document.querySelector('.saved-queries-bar')?.classList.toggle('hidden', !p.showSavedQueries);
  document.querySelector('.explorer-panel')?.classList.toggle('hidden', !p.showExplorer);
  $('#view-ai')?.classList.toggle('no-explorer', !p.showExplorer);

  if (switchToDefault) {
    switchView(effectiveVisible.includes(p.defaultView) ? p.defaultView : (effectiveVisible[0] || 'ai'));
  } else if (!effectiveVisible.includes(state.activeView)) {
    switchView(effectiveVisible.includes(p.defaultView) ? p.defaultView : (effectiveVisible[0] || 'ai'));
  }
}

function renderCustomizeModal() {
  if (!draftDashboardPrefs) return;
  const listEl = $('#customize-views-list');
  if (!listEl) return;

  const visibleSet = new Set(draftDashboardPrefs.visibleViews);
  listEl.innerHTML = draftDashboardPrefs.viewOrder.map((viewId, idx) => {
    const meta = DASHBOARD_VIEWS.find(v => v.id === viewId);
    if (!meta) return '';
    const isVisible = visibleSet.has(viewId);
    const isDefault = draftDashboardPrefs.defaultView === viewId;
    return `
      <div class="customize-view-row ${isVisible ? '' : 'is-hidden'}" data-view-id="${escapeHtml(viewId)}">
        <label class="customize-view-left">
          <input type="checkbox" class="cust-view-check" data-view="${escapeHtml(viewId)}" ${isVisible ? 'checked' : ''} />
          <span>${escapeHtml(meta.label)}</span>
        </label>
        <div class="customize-view-controls">
          <button type="button" class="cust-icon-btn cust-default-btn ${isDefault ? 'is-default' : ''}" data-view="${escapeHtml(viewId)}" title="Imposta come scheda iniziale" ${isVisible ? '' : 'disabled'}>★</button>
          <button type="button" class="cust-icon-btn cust-up-btn" data-idx="${idx}" title="Sposta su" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="cust-icon-btn cust-down-btn" data-idx="${idx}" title="Sposta giù" ${idx === draftDashboardPrefs.viewOrder.length - 1 ? 'disabled' : ''}>↓</button>
        </div>
      </div>
    `;
  }).join('');

  $('#cust-show-kpi').checked = draftDashboardPrefs.showKpiBar;
  $('#cust-show-quick-prompts').checked = draftDashboardPrefs.showQuickPrompts;
  $('#cust-show-saved-queries').checked = draftDashboardPrefs.showSavedQueries;
  $('#cust-show-explorer').checked = draftDashboardPrefs.showExplorer;

  listEl.querySelectorAll('.cust-view-check').forEach(chk => {
    chk.addEventListener('change', () => {
      const id = chk.dataset.view;
      if (!chk.checked && draftDashboardPrefs.visibleViews.length <= 1) {
        chk.checked = true;
        $('#cust-status-msg').textContent = 'Almeno una scheda deve restare visibile.';
        return;
      }
      $('#cust-status-msg').textContent = '';
      if (chk.checked) {
        if (!draftDashboardPrefs.visibleViews.includes(id)) {
          draftDashboardPrefs.visibleViews.push(id);
        }
      } else {
        draftDashboardPrefs.visibleViews = draftDashboardPrefs.visibleViews.filter(v => v !== id);
        if (draftDashboardPrefs.defaultView === id) {
          draftDashboardPrefs.defaultView = draftDashboardPrefs.visibleViews[0];
        }
      }
      renderCustomizeModal();
    });
  });

  listEl.querySelectorAll('.cust-default-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.view;
      if (draftDashboardPrefs.visibleViews.includes(id)) {
        draftDashboardPrefs.defaultView = id;
        renderCustomizeModal();
      }
    });
  });

  listEl.querySelectorAll('.cust-up-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.idx);
      if (i <= 0) return;
      const arr = draftDashboardPrefs.viewOrder;
      [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
      renderCustomizeModal();
    });
  });

  listEl.querySelectorAll('.cust-down-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.idx);
      const arr = draftDashboardPrefs.viewOrder;
      if (i < 0 || i >= arr.length - 1) return;
      [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
      renderCustomizeModal();
    });
  });
}

$('#btn-customize')?.addEventListener('click', () => {
  draftDashboardPrefs = normalizeDashboardPrefs(currentDashboardPrefs);
  $('#cust-status-msg').textContent = '';
  document.querySelectorAll('.customize-preset-btn').forEach(b => b.classList.remove('active'));
  renderCustomizeModal();
  $('#modal-customize')?.classList.remove('hidden');
});

document.querySelectorAll('.customize-preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const presetKey = btn.dataset.preset;
    const preset = DASHBOARD_PRESETS[presetKey];
    if (!preset) return;
    document.querySelectorAll('.customize-preset-btn').forEach(b => b.classList.toggle('active', b === btn));
    draftDashboardPrefs = normalizeDashboardPrefs(preset);
    $('#cust-status-msg').textContent = `Profilo "${btn.textContent.trim()}" applicato (clicca Salva per confermare).`;
    renderCustomizeModal();
  });
});

$('#cust-show-kpi')?.addEventListener('change', (e) => {
  if (draftDashboardPrefs) draftDashboardPrefs.showKpiBar = e.target.checked;
});
$('#cust-show-quick-prompts')?.addEventListener('change', (e) => {
  if (draftDashboardPrefs) draftDashboardPrefs.showQuickPrompts = e.target.checked;
});
$('#cust-show-saved-queries')?.addEventListener('change', (e) => {
  if (draftDashboardPrefs) draftDashboardPrefs.showSavedQueries = e.target.checked;
});
$('#cust-show-explorer')?.addEventListener('change', (e) => {
  if (draftDashboardPrefs) draftDashboardPrefs.showExplorer = e.target.checked;
});

$('#cust-reset-btn')?.addEventListener('click', () => {
  draftDashboardPrefs = normalizeDashboardPrefs(DASHBOARD_PRESETS.full);
  document.querySelectorAll('.customize-preset-btn').forEach(b => b.classList.remove('active'));
  $('#cust-status-msg').textContent = 'Impostazioni predefinite pronte (clicca Salva per confermare).';
  renderCustomizeModal();
});

$('#cust-save-btn')?.addEventListener('click', async () => {
  if (!draftDashboardPrefs) return;
  const saved = await saveDashboardPrefs(draftDashboardPrefs);
  applyDashboardPrefs(saved);
  $('#modal-customize')?.classList.add('hidden');
});

// ==========================================
// BILANCIO & COMPETENZA IN TEMPO REALE
// ==========================================
let bilancioEditKey = null;
let lastBilancioData = null;
let bilancioRenderLimit = 150;

const BILANCIO_ANOMALIA_DESC = {
  COSTI_SENZA_SALDO: 'Sono presenti costi (materiali/posa o fattura di acquisto) ma non risulta emessa alcuna fattura di saldo al cliente: a bilancio i costi vanno sospesi come Lavori in Corso / Rimanenze oppure va emessa la fattura di saldo.',
  CONSEGNATO_NON_SALDATO: 'Risulta emesso almeno un DDT di consegna al cliente ma manca la fattura di saldo: se il lavoro è ultimato entro la data di taglio, valutare la rilevazione di Fattura da Emettere.',
  STORICO_AI_SENZA_SALDO: 'La commessa è archiviata in Storico AI, ma nei documenti Giobby collegati non è stata trovata una fattura di saldo (INTSAL/ESTSAL): verificare se il saldo è stato emesso con altro codice/riferimento.',
  SOLO_GIOBBY_NON_COLLEGATA: 'Documenti trovati su Giobby (OF/OC/FTV/FTA) non collegati a nessuna scheda commessa/cantiere nel cruscotto: verificare abbinamento o stato lavoro.'
};

function buildBilancioQueryParams() {
  const cutoff = $('#bil-cutoff')?.value || '';
  const q = $('#bil-search')?.value.trim() || '';
  const voce = $('#bil-voce')?.value || '';
  const onlyAnom = Boolean($('#bil-only-anom')?.checked);
  const onlyFtaNoSaldo = Boolean($('#bil-only-fta-no-saldo')?.checked);
  const p = new URLSearchParams();
  if (cutoff) p.set('cutoffDate', cutoff);
  if (q) p.set('q', q);
  if (voce) p.set('voce', voce);
  if (onlyAnom) p.set('onlyAnomalies', 'true');
  if (onlyFtaNoSaldo) p.set('onlyFtaNoSaldo', 'true');
  return p.toString();
}

async function loadBilancioCompetenza() {
  const cutoffInput = $('#bil-cutoff');
  if (cutoffInput && !cutoffInput.value) {
    cutoffInput.value = new Date().toISOString().slice(0, 10);
  }
  const tbody = $('#bil-tbody');
  if (tbody) tbody.innerHTML = '<tr><td colspan="13">Calcolo bilancio in tempo reale...</td></tr>';
  bilancioRenderLimit = 150;

  try {
    const qs = buildBilancioQueryParams();
    const data = await api(`/api/hub/bilancio-commesse?${qs}`);
    lastBilancioData = data;
    renderBilancioCompetenza(data);
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="13" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
  }
}

function renderBilancioCompetenza(data) {
  const s = data.summary || {};
  const sumEl = $('#bil-summary');
  if (sumEl) {
    sumEl.innerHTML = `
      <div class="summary-card"><div class="summary-label">Lavori in Corso / Rimanenze (${fmtNumIt(s.lavori_in_corso_count)})</div><div class="summary-val">${fmtEur(s.lavori_in_corso_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Fatture da Emettere (${fmtNumIt(s.fatture_da_emettere_count)})</div><div class="summary-val">${fmtEur(s.fatture_da_emettere_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Acconti da Clienti (Passivo)</div><div class="summary-val">${fmtEur(s.acconti_da_clienti_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Fatture da Ricevere (${fmtNumIt(s.fatture_da_ricevere_count)})</div><div class="summary-val">${fmtEur(s.fatture_da_ricevere_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Anticipi a Fornitori</div><div class="summary-val">${fmtEur(s.anticipi_fornitori_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Da Rendere / Rivendere</div><div class="summary-val">${fmtEur(s.da_rendere_rivendere_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Anomalie rilevate</div><div class="summary-val" style="color:${(s.anomalie_count || 0) > 0 ? '#f59e0b' : 'inherit'}">${fmtNumIt(s.anomalie_count)}</div></div>
      <div class="summary-card"><div class="summary-label">Competenza OK (Saldate)</div><div class="summary-val">${fmtNumIt(s.competenza_ok_count)} / ${fmtNumIt(s.totale_commesse)}</div></div>
    `;
  }

  const countEl = $('#bil-count-label');
  if (countEl) countEl.textContent = `${fmtNumIt(data.total_filtered)} commesse (al ${fmtDateIt(s.cutoff_date)})`;

  const tbody = $('#bil-tbody');
  if (tbody) {
    const rows = data.rows || [];
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="13">Nessuna commessa trovata con i filtri selezionati.</td></tr>';
    } else {
      const visibleLimit = Math.min(rows.length, bilancioRenderLimit);
      const html = [];
      for (let i = 0; i < visibleLimit; i++) {
        const r = rows[i];
        const badgeStorico = r.in_storico_ai ? '<span class="badge">Storico AI</span>' : '';
        const badgeGiobby = r.is_unlinked_giobby ? '<span class="badge">Solo Giobby</span>' : '';
        const anomHtml = (r.anomalie || []).map(a => {
          const tip = BILANCIO_ANOMALIA_DESC[a] || a;
          return `<span class="badge bil-anom-badge" data-tooltip="${escapeHtml(tip)}" title="${escapeHtml(tip)}">${escapeHtml(a)}</span>`;
        }).join(' ');
        const noteHtml = r.override?.nota ? `<div style="font-size:11px;color:var(--text-muted);margin-top:3px">${escapeHtml(r.override.nota)}</div>` : '';
        const ovBadge = r.override?.forza_voce || r.override?.valore_rettificato != null ? ' ✏️' : '';

        const ftaLinks = (r.fatture_acquisto || []).map(f => {
          const label = `FTA ${f.numero || '?'} (${fmtEur(f.totale)})`;
          return f.giobby_url
            ? `<a href="${escapeHtml(f.giobby_url)}" target="_blank" rel="noopener" title="${escapeHtml(f.fornitore)} - ${escapeHtml(fmtDateIt(f.data))}" style="color:#38bdf8;text-decoration:underline;display:block">${escapeHtml(label)}</a>`
            : `<span style="display:block">${escapeHtml(label)}</span>`;
        }).join('');
        const ofLinks = (!ftaLinks && (r.ordini_fornitore || []).length > 0)
          ? r.ordini_fornitore.map(o => {
              const label = `OF ${o.numero || '?'} (${fmtEur(o.totale)})`;
              return o.giobby_url
                ? `<a href="${escapeHtml(o.giobby_url)}" target="_blank" rel="noopener" style="color:#94a3b8;text-decoration:underline;display:block;font-size:11px">${escapeHtml(label)}</a>`
                : `<span style="display:block;font-size:11px;color:#94a3b8">${escapeHtml(label)}</span>`;
            }).join('')
          : '';
        const docAcqHtml = ftaLinks || ofLinks || '<span style="color:var(--text-muted)">-</span>';

        html.push(`
          <tr>
            <td style="color:var(--text-muted);font-size:12px">${fmtNumIt(i + 1)}</td>
            <td><strong>${escapeHtml(r.codice)}</strong> ${badgeStorico} ${badgeGiobby}</td>
            <td>${escapeHtml(r.cliente)}</td>
            <td style="font-size:12px">${escapeHtml(r.fornitore || '-')}</td>
            <td>${escapeHtml(r.stato_operativo)}</td>
            <td>${fmtEur(r.ricavo_previsto)}</td>
            <td>${fmtEur(r.costi_totali)}<div style="font-size:11px;color:var(--text-muted)">Mat ${fmtEur(r.costi_materiali)} / Posa ${fmtEur(r.costi_posa)}</div></td>
            <td>${docAcqHtml}</td>
            <td>${fmtEur(r.fatturato_cliente)}<div style="font-size:11px;color:var(--text-muted)">Acc ${fmtEur(r.acconti_fatturati)} / Sal ${fmtEur(r.saldo_fatturato)}</div></td>
            <td><strong>${escapeHtml(r.voce_label)}${ovBadge}</strong></td>
            <td>
              <strong>${fmtEur(r.valore_bilancio)}</strong>
              ${r.acconti_da_clienti > 0 ? `<div style="font-size:11px;color:#60a5fa">Acc. clienti: ${fmtEur(r.acconti_da_clienti)}</div>` : ''}
              ${r.costo_posa_atteso > 0 ? `<div style="font-size:11px;color:#f87171">Fatt. ric. posa: ${fmtEur(r.costo_posa_atteso)}</div>` : ''}
            </td>
            <td>${anomHtml || '-'}${noteHtml}</td>
            <td style="white-space:nowrap">
              <button class="btn-ghost bil-edit-btn" data-key="${escapeHtml(r.commessa_key)}" type="button" style="padding:4px 8px;font-size:12px">✏️ Rettifica</button>
              ${r.voce_bilancio === 'ESCLUDI'
                ? `<button class="btn-ghost bil-del-ov" data-key="${escapeHtml(r.commessa_key)}" title="Ripristina riga nel bilancio" type="button" style="padding:4px 8px;font-size:12px">↩️</button>`
                : `<button class="btn-ghost bil-exclude-btn" data-key="${escapeHtml(r.commessa_key)}" title="Elimina/escludi riga dal bilancio" type="button" style="padding:4px 8px;font-size:12px">🗑️</button>`}
            </td>
          </tr>
        `);

        if (bilancioEditKey === r.commessa_key) {
          const opts = (data.voci || []).map(v =>
            `<option value="${escapeHtml(v.code)}" ${(r.override?.forza_voce || r.voce_bilancio) === v.code ? 'selected' : ''}>${escapeHtml(v.label)}</option>`
          ).join('');
          html.push(`
            <tr style="background:rgba(255,255,255,0.04)">
              <td colspan="13">
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 0">
                  <select id="bil-ed-voce" style="max-width:230px">${opts}</select>
                  <input id="bil-ed-val" type="number" step="0.01" placeholder="Valore rettificato € (vuoto=auto)" value="${r.override?.valore_rettificato ?? ''}" style="max-width:190px" />
                  <input id="bil-ed-posa" type="number" step="0.01" placeholder="Fatt. da ricevere posa €" value="${r.override?.costo_posa_atteso ?? ''}" style="max-width:170px" />
                  <input id="bil-ed-nota" type="text" placeholder="Nota per commercialista..." value="${escapeHtml(r.override?.nota || '')}" style="min-width:220px;flex:1" />
                  <button class="btn-primary bil-save-ov" data-key="${escapeHtml(r.commessa_key)}" type="button">💾 Salva</button>
                  ${r.override ? `<button class="btn-ghost bil-del-ov" data-key="${escapeHtml(r.commessa_key)}" type="button">🗑️ Ripristina Auto</button>` : ''}
                  <button class="btn-ghost bil-cancel-ov" type="button">Annulla</button>
                </div>
              </td>
            </tr>
          `);
        }
      }
      if (rows.length > visibleLimit) {
        const rem = rows.length - visibleLimit;
        html.push(`
          <tr>
            <td colspan="13" style="text-align:center;padding:12px;background:rgba(255,255,255,0.02)">
              <span style="color:var(--text-muted);font-size:12px;margin-right:10px">Visualizzate ${fmtNumIt(visibleLimit)} di ${fmtNumIt(rows.length)} righe</span>
              <button class="btn-ghost bil-show-more" type="button" style="padding:4px 10px;font-size:12px;margin-right:6px">Mostra altre 200 (${fmtNumIt(rem)} rimanenti)</button>
              <button class="btn-ghost bil-show-all" type="button" style="padding:4px 10px;font-size:12px">Mostra tutte (${fmtNumIt(rows.length)})</button>
            </td>
          </tr>
        `);
      }
      tbody.innerHTML = html.join('');
    }
  }

  const antBody = $('#bil-anticipi-tbody');
  if (antBody) {
    const ants = data.anticipi_fornitori || [];
    if (ants.length === 0) {
      antBody.innerHTML = '<tr><td colspan="6">Nessun anticipo generico registrato alla data di taglio.</td></tr>';
    } else {
      antBody.innerHTML = ants.map(a => `
        <tr>
          <td>${escapeHtml(fmtDateIt(a.data))}</td>
          <td><strong>${escapeHtml(a.fornitore)}</strong></td>
          <td>${escapeHtml(a.documento || '-')}</td>
          <td><strong>${fmtEur(a.importo)}</strong></td>
          <td>${escapeHtml(a.nota || '-')}</td>
          <td><button class="btn-ghost bil-del-ant" data-id="${escapeHtml(a.id)}" type="button" style="padding:3px 8px;font-size:12px">🗑️</button></td>
        </tr>
      `).join('');
    }
  }
}

$('#bil-tbody')?.addEventListener('click', async (e) => {
  if (e.target.closest('.bil-show-more')) {
    bilancioRenderLimit += 200;
    if (lastBilancioData) renderBilancioCompetenza(lastBilancioData);
    return;
  }
  if (e.target.closest('.bil-show-all')) {
    bilancioRenderLimit = 999999;
    if (lastBilancioData) renderBilancioCompetenza(lastBilancioData);
    return;
  }
  const editBtn = e.target.closest('.bil-edit-btn');
  if (editBtn) {
    const k = editBtn.dataset.key;
    bilancioEditKey = bilancioEditKey === k ? null : k;
    if (lastBilancioData) renderBilancioCompetenza(lastBilancioData);
    return;
  }
  if (e.target.closest('.bil-cancel-ov')) {
    bilancioEditKey = null;
    if (lastBilancioData) renderBilancioCompetenza(lastBilancioData);
    return;
  }
  const saveBtn = e.target.closest('.bil-save-ov');
  if (saveBtn) {
    const commessa_key = saveBtn.dataset.key;
    const forza_voce = $('#bil-ed-voce')?.value || '';
    const valore_rettificato = $('#bil-ed-val')?.value ?? '';
    const costo_posa_atteso = $('#bil-ed-posa')?.value ?? '';
    const nota = $('#bil-ed-nota')?.value || '';
    await api('/api/hub/bilancio-commesse/override', {
      method: 'POST',
      body: JSON.stringify({ commessa_key, forza_voce, valore_rettificato, costo_posa_atteso, nota })
    });
    bilancioEditKey = null;
    await loadBilancioCompetenza();
    return;
  }
  const delBtn = e.target.closest('.bil-del-ov');
  if (delBtn) {
    await api(`/api/hub/bilancio-commesse/override/${encodeURIComponent(delBtn.dataset.key)}`, { method: 'DELETE' });
    bilancioEditKey = null;
    await loadBilancioCompetenza();
    return;
  }
  const exclBtn = e.target.closest('.bil-exclude-btn');
  if (exclBtn) {
    const commessa_key = exclBtn.dataset.key;
    await api('/api/hub/bilancio-commesse/override', {
      method: 'POST',
      body: JSON.stringify({
        commessa_key,
        forza_voce: 'ESCLUDI',
        nota: 'Esclusa direttamente dalla tabella bilancio'
      })
    });
    if (bilancioEditKey === commessa_key) bilancioEditKey = null;
    await loadBilancioCompetenza();
  }
});

$('#bil-anticipi-tbody')?.addEventListener('click', async (e) => {
  const delAnt = e.target.closest('.bil-del-ant');
  if (!delAnt) return;
  await api(`/api/hub/bilancio-commesse/anticipi/${encodeURIComponent(delAnt.dataset.id)}`, { method: 'DELETE' });
  await loadBilancioCompetenza();
});

$('#bil-ant-add')?.addEventListener('click', async () => {
  const fornitore = $('#bil-ant-forn')?.value.trim() || '';
  const documento = $('#bil-ant-doc')?.value.trim() || '';
  const data = $('#bil-ant-data')?.value || '';
  const importo = Number($('#bil-ant-imp')?.value || 0);
  const nota = $('#bil-ant-nota')?.value.trim() || '';
  if (!fornitore || importo <= 0) {
    alert('Inserisci almeno Fornitore e Importo > 0.');
    return;
  }
  await api('/api/hub/bilancio-commesse/anticipi', {
    method: 'POST',
    body: JSON.stringify({ fornitore, documento, data, importo, nota })
  });
  $('#bil-ant-forn').value = '';
  $('#bil-ant-doc').value = '';
  $('#bil-ant-imp').value = '';
  $('#bil-ant-nota').value = '';
  await loadBilancioCompetenza();
});

$('#bil-refresh-btn')?.addEventListener('click', loadBilancioCompetenza);
$('#bil-sync-fta-btn')?.addEventListener('click', async () => {
  const btn = $('#bil-sync-fta-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Indicizzazione FTA...';
  }
  try {
    const res = await api('/api/hub/bilancio-commesse/sync-fta', {
      method: 'POST',
      body: JSON.stringify({ maxDocs: 600 })
    });
    if (btn) btn.textContent = `✅ FTA indicizzate (${res.total_cached || 0})`;
    await loadBilancioCompetenza();
  } catch (err) {
    alert(err.message);
    if (btn) btn.textContent = '🔄 Indicizza Righe FTA';
  } finally {
    if (btn) btn.disabled = false;
  }
});
$('#bil-cutoff')?.addEventListener('change', loadBilancioCompetenza);
$('#bil-voce')?.addEventListener('change', loadBilancioCompetenza);
$('#bil-only-anom')?.addEventListener('change', loadBilancioCompetenza);
$('#bil-only-fta-no-saldo')?.addEventListener('change', loadBilancioCompetenza);
let bilSearchTimer = null;
$('#bil-search')?.addEventListener('input', () => {
  clearTimeout(bilSearchTimer);
  bilSearchTimer = setTimeout(loadBilancioCompetenza, 300);
});
$('#bil-export-xlsx')?.addEventListener('click', async () => {
  try {
    const qs = buildBilancioQueryParams();
    const cut = ($('#bil-cutoff')?.value || 'oggi').replace(/[^0-9-]/g, '');
    await downloadCsvWithAuth(`/api/hub/bilancio-commesse/export.xlsx?${qs}`, `bilancio_competenza_${cut}.xlsx`);
  } catch (err) {
    alert(err.message);
  }
});

// Temi colori
const THEMES = [
  { id: 'whatsapp', label: '💬 WhatsApp Dark', metaColor: '#202c33' },
  { id: 'default', label: '🌌 Blu Scuro', metaColor: '#0f1419' },
  { id: 'emerald', label: '🌲 Verde Parquet', metaColor: '#0e1512' },
  { id: 'light', label: '☀️ Chiaro', metaColor: '#ffffff' }
];

function applyTheme(themeId) {
  const chosen = THEMES.find(t => t.id === themeId) || THEMES[0];
  if (chosen.id === 'default') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', chosen.id);
  }
  localStorage.setItem('ai_hub_theme', chosen.id);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', chosen.metaColor);
  document.querySelectorAll('.theme-preset-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.theme === chosen.id);
    btn.style.borderColor = btn.dataset.theme === chosen.id ? 'var(--accent)' : '';
  });
}

applyTheme(localStorage.getItem('ai_hub_theme') || 'whatsapp');

document.querySelectorAll('.theme-preset-btn').forEach(btn => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
});

// Mobile & PWA
const mobileMediaQuery = window.matchMedia('(max-width: 860px)');
// Modalità compatta (nasconde KPI bar e compatta header per massimo spazio dati)
const btnCompactUi = $('#btn-compact-ui');
let compactUiEnabled = localStorage.getItem('ai_hub_compact_ui') !== '0';
function applyCompactUi(enabled) {
  compactUiEnabled = Boolean(enabled);
  document.body.classList.toggle('compact-ui', compactUiEnabled);
  if (btnCompactUi) {
    btnCompactUi.textContent = compactUiEnabled ? '⤢ Espandi' : '🗜️ Compatta';
    btnCompactUi.classList.toggle('active', compactUiEnabled);
  }
}
btnCompactUi?.addEventListener('click', () => {
  applyCompactUi(!compactUiEnabled);
  localStorage.setItem('ai_hub_compact_ui', compactUiEnabled ? '1' : '0');
});
let permModalState = null;

function renderPermissionsModal() {
  const body = $('#permissions-modal-body');
  if (!body || !permModalState) return;
  const { allViews, roles, roleViews, knownUsers } = permModalState;

  const roleCardsHtml = roles.map(role => {
    const selected = new Set(roleViews[role] || []);
    const checks = allViews.map(v => `
      <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:3px 6px;border:1px solid var(--border);border-radius:6px;cursor:pointer">
        <input type="checkbox" class="perm-role-cb" data-role="${role}" data-view="${v.id}" ${selected.has(v.id) ? 'checked' : ''} style="width:auto;margin:0" />
        <span>${escapeHtml(v.label)}</span>
      </label>
    `).join('');
    return `
      <div style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:10px;">
        <div style="font-weight:700;font-size:13px;margin-bottom:6px;">Ruolo: <code>${escapeHtml(role)}</code></div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">${checks}</div>
      </div>
    `;
  }).join('');

  const usersRowsHtml = knownUsers.map(u => {
    const opts = roles.map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r}</option>`).join('');
    const hasCustom = Array.isArray(u.customViews);
    const customChecks = hasCustom ? allViews.map(v => `
      <label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;margin-right:6px;">
        <input type="checkbox" class="perm-user-custom-cb" data-user="${escapeHtml(u.name)}" data-view="${v.id}" ${u.customViews.includes(v.id) ? 'checked' : ''} style="width:auto;margin:0" />
        ${escapeHtml(v.label)}
      </label>
    `).join('') : '';
    return `
      <tr>
        <td><strong>${escapeHtml(u.name)}</strong> <span class="muted-small">(${escapeHtml(u.baseType)})</span></td>
        <td><select class="perm-user-role" data-user="${escapeHtml(u.name)}" style="padding:4px 8px;font-size:12px">${opts}</select></td>
        <td>
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer">
            <input type="checkbox" class="perm-user-custom-toggle" data-user="${escapeHtml(u.name)}" ${hasCustom ? 'checked' : ''} style="width:auto;margin:0" />
            Eccezione viste
          </label>
          ${hasCustom ? `<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:4px">${customChecks}</div>` : ''}
        </td>
        <td>${u.isExtra ? `<button type="button" class="btn-ghost perm-remove-extra" data-user="${escapeHtml(u.name)}" style="padding:2px 6px;font-size:11px">🗑️</button>` : '—'}</td>
      </tr>
    `;
  }).join('');

  body.innerHTML = `
    <p class="muted-small" style="margin-top:0">Solo <strong>Fulvio</strong>, <strong>Daniel</strong> e <strong>Francesco</strong> possono modificare ruoli e permessi. I blocchi sono attivi sia sulla grafica che sulle API del server.</p>
    <h4 style="margin:8px 0">1. Viste abilitate per Ruolo</h4>
    ${roleCardsHtml}
    <h4 style="margin:14px 0 8px">2. Assegnazione Ruoli per Utente</h4>
    <div class="table-wrap" style="margin-bottom:14px">
      <table class="data-table" style="font-size:12px">
        <thead><tr><th>Utente</th><th>Ruolo</th><th>Eccezioni</th><th>Azioni</th></tr></thead>
        <tbody>${usersRowsHtml}</tbody>
      </table>
    </div>
    <h4 style="margin:10px 0 6px">3. Aggiungi Utente di Reparto (PIN dedicato)</h4>
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
      <input id="perm-new-name" type="text" placeholder="Nome utente (es. Luca Magazzino)" style="max-width:210px" />
      <input id="perm-new-pin" type="text" placeholder="PIN (es. mag3001)" style="max-width:140px" />
      <select id="perm-new-role" style="max-width:170px">${roles.map(r => `<option value="${r}" ${r === 'MAGAZZINO' ? 'selected' : ''}>${r}</option>`).join('')}</select>
      <button type="button" id="perm-add-user-btn" class="btn-ghost">➕ Aggiungi Utente</button>
    </div>
  `;

  body.querySelectorAll('.perm-role-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const role = cb.dataset.role;
      const view = cb.dataset.view;
      const set = new Set(permModalState.roleViews[role] || []);
      if (cb.checked) set.add(view); else set.delete(view);
      permModalState.roleViews[role] = [...set];
    });
  });

  body.querySelectorAll('.perm-user-role').forEach(sel => {
    sel.addEventListener('change', () => {
      const u = permModalState.knownUsers.find(x => x.name === sel.dataset.user);
      if (u) u.role = sel.value;
    });
  });

  body.querySelectorAll('.perm-user-custom-toggle').forEach(cb => {
    cb.addEventListener('change', () => {
      const u = permModalState.knownUsers.find(x => x.name === cb.dataset.user);
      if (!u) return;
      u.customViews = cb.checked ? [...(permModalState.roleViews[u.role] || ['ai'])] : null;
      renderPermissionsModal();
    });
  });

  body.querySelectorAll('.perm-user-custom-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const u = permModalState.knownUsers.find(x => x.name === cb.dataset.user);
      if (!u || !Array.isArray(u.customViews)) return;
      const set = new Set(u.customViews);
      if (cb.checked) set.add(cb.dataset.view); else set.delete(cb.dataset.view);
      u.customViews = [...set];
    });
  });

  body.querySelector('#perm-add-user-btn')?.addEventListener('click', async () => {
    const name = body.querySelector('#perm-new-name')?.value.trim() || '';
    const pin = body.querySelector('#perm-new-pin')?.value.trim() || '';
    const role = body.querySelector('#perm-new-role')?.value || 'MAGAZZINO';
    if (!name || !pin) return alert('Inserisci nome e PIN.');
    try {
      const res = await api('/api/hub/permissions', {
        method: 'POST',
        body: JSON.stringify({ addExtraUser: { name, pin, role } })
      });
      permModalState = res;
      renderPermissionsModal();
    } catch (err) {
      alert(err.message);
    }
  });

  body.querySelectorAll('.perm-remove-extra').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.user;
      if (!confirm(`Rimuovere l'utente aggiuntivo "${name}"?`)) return;
      try {
        const res = await api('/api/hub/permissions', {
          method: 'POST',
          body: JSON.stringify({ removeExtraUser: name })
        });
        permModalState = res;
        renderPermissionsModal();
      } catch (err) {
        alert(err.message);
      }
    });
  });
}

$('#btn-permissions')?.addEventListener('click', async () => {
  $('#modal-permissions')?.classList.remove('hidden');
  $('#perm-save-msg').textContent = '';
  try {
    permModalState = await api('/api/hub/permissions');
    renderPermissionsModal();
  } catch (err) {
    $('#permissions-modal-body').innerHTML = `<div class="error-msg">${escapeHtml(err.message)}</div>`;
  }
});

$('#perm-save-btn')?.addEventListener('click', async () => {
  if (!permModalState) return;
  const userAssignments = {};
  for (const u of permModalState.knownUsers) {
    userAssignments[u.name] = {
      role: u.role,
      customViews: Array.isArray(u.customViews) ? u.customViews : null
    };
  }
  try {
    permModalState = await api('/api/hub/permissions', {
      method: 'POST',
      body: JSON.stringify({ roleViews: permModalState.roleViews, userAssignments })
    });
    $('#perm-save-msg').textContent = '✅ Permessi salvati.';
    renderPermissionsModal();
  } catch (err) {
    $('#perm-save-msg').textContent = `❌ ${err.message}`;
  }
});

applyCompactUi(compactUiEnabled);
initDepartmentTabs();

const btnToggleQuickDrawer = $('#btn-toggle-quick-drawer');
const chatQuickDrawer = $('#chat-quick-drawer');
btnToggleQuickDrawer?.addEventListener('click', () => {
  if (!chatQuickDrawer) return;
  const isHidden = chatQuickDrawer.classList.toggle('hidden');
  btnToggleQuickDrawer.textContent = isHidden ? '⚡ Rapide ▾' : '⚡ Rapide ▴';
  btnToggleQuickDrawer.classList.toggle('active', !isHidden);
});

$('#btn-clear-chat')?.addEventListener('click', () => {
  state.history = [];
  const box = $('#chat-messages');
  if (box) {
    box.innerHTML = '<div class="msg msg-assistant"><div class="msg-body"><p>Chat pulita. Scrivi una nuova domanda o seleziona una commessa/cantiere.</p></div></div>';
  }
  const inp = $('#chat-input');
  if (inp) {
    inp.value = '';
    inp.focus();
  }
});

let mobilePreviewEnabled = localStorage.getItem('ai_hub_mobile_preview') === '1';

function syncMobileUiMode() {
  const isNativeMobile = mobileMediaQuery.matches;
  const activeMobileUi = isNativeMobile || mobilePreviewEnabled;
  document.body.classList.toggle('mobile-ui', activeMobileUi);
  document.body.classList.toggle('mobile-preview', !isNativeMobile && mobilePreviewEnabled);
  const previewBtn = $('#btn-mobile-preview');
  if (previewBtn) {
    previewBtn.textContent = mobilePreviewEnabled ? '💻 Torna a Desktop' : '📱 Vista Mobile';
  }
}

syncMobileUiMode();
mobileMediaQuery.addEventListener?.('change', syncMobileUiMode);

$('#btn-mobile-preview')?.addEventListener('click', () => {
  mobilePreviewEnabled = !mobilePreviewEnabled;
  localStorage.setItem('ai_hub_mobile_preview', mobilePreviewEnabled ? '1' : '0');
  syncMobileUiMode();
});

$('#btn-mobile-explorer')?.addEventListener('click', () => {
  const panel = document.querySelector('.explorer-panel');
  if (!panel) return;
  panel.classList.add('mobile-open');
  if (!$('#explorer-list')?.children.length) loadExplorer();
});

$('#btn-explorer-close')?.addEventListener('click', () => {
  document.querySelector('.explorer-panel')?.classList.remove('mobile-open');
});

$('#explorer-list')?.addEventListener('click', (e) => {
  if (e.target.closest('.exp-card')) {
    document.querySelector('.explorer-panel')?.classList.remove('mobile-open');
  }
});

$('#tck-mobile-back')?.addEventListener('click', () => {
  $('#view-tickets')?.classList.remove('tck-mobile-chat-open');
});

document.querySelectorAll('.mobile-nav-btn[data-view]').forEach(btn => {
  btn.addEventListener('click', () => {
    switchView(btn.dataset.view);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
});

$('#mobile-nav-more')?.addEventListener('click', () => {
  const viewsBox = $('#mobile-menu-views');
  const actionsBox = $('#mobile-menu-actions');
  if (viewsBox) {
    viewsBox.innerHTML = '';
    document.querySelectorAll('.view-nav .view-btn').forEach(srcBtn => {
      if (srcBtn.classList.contains('hidden')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mobile-menu-view-btn${srcBtn.dataset.view === state.activeView ? ' active' : ''}`;
      btn.innerHTML = srcBtn.innerHTML;
      btn.addEventListener('click', () => {
        $('#mobile-menu-modal')?.classList.add('hidden');
        switchView(srcBtn.dataset.view);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
      viewsBox.appendChild(btn);
    });
  }
  if (actionsBox) {
    actionsBox.innerHTML = '';
    const actionIds = ['#btn-install-app', '#btn-enable-notifs', '#btn-mobile-preview', '#btn-sync-live', '#btn-customize', '#btn-status', '#btn-settings', '#btn-logout'];
    for (const id of actionIds) {
      const src = $(id);
      if (!src || src.classList.contains('hidden')) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-ghost';
      btn.textContent = src.textContent;
      btn.addEventListener('click', () => {
        $('#mobile-menu-modal')?.classList.add('hidden');
        src.click();
      });
      actionsBox.appendChild(btn);
    }
    const themeBtn = document.createElement('button');
    themeBtn.type = 'button';
    themeBtn.className = 'btn-ghost';
    const curId = localStorage.getItem('ai_hub_theme') || 'whatsapp';
    const curTheme = THEMES.find(t => t.id === curId) || THEMES[0];
    themeBtn.textContent = `🎨 Tema: ${curTheme.label}`;
    themeBtn.addEventListener('click', () => {
      const idx = THEMES.findIndex(t => t.id === (localStorage.getItem('ai_hub_theme') || 'whatsapp'));
      const next = THEMES[(idx + 1) % THEMES.length];
      applyTheme(next.id);
      themeBtn.textContent = `🎨 Tema: ${next.label}`;
    });
    actionsBox.appendChild(themeBtn);
  }
  $('#mobile-menu-modal')?.classList.remove('hidden');
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

let deferredInstallPrompt = null;
const installBtn = $('#btn-install-app');
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  installBtn?.classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  installBtn?.classList.add('hidden');
});

installBtn?.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice.catch(() => {});
  deferredInstallPrompt = null;
  installBtn.classList.add('hidden');
});

// ==========================================
// RIMANENZE COMMERCIALISTA (EM SENZA DDT + G26)
// ==========================================
let lastCommRimData = null;
let lastCommRimSearchData = null;
let lastCommRimSearchRow = null;
let commRimEditKey = null;
const commRimSelectedKeys = new Set();

function updateCommRimBulkButton() {
  const btn = $('#commrim-bulk-storico-btn');
  if (!btn) return;
  const n = commRimSelectedKeys.size;
  btn.textContent = `📦 Sposta selezionate in Storico (${n})`;
  btn.classList.toggle('hidden', n === 0);
}

function buildCommRimQueryParams() {
  const cutoff = $('#commrim-cutoff')?.value || '';
  const q = $('#commrim-search')?.value.trim() || '';
  const section = $('#commrim-section')?.value || 'all';
  const supplier = $('#commrim-supplier')?.value || '';
  const valFilter = $('#commrim-val-filter')?.value || 'all';
  const p = new URLSearchParams();
  if (cutoff) p.set('cutoffDate', cutoff);
  if (q) p.set('q', q);
  if (section && section !== 'all') p.set('section', section);
  if (supplier) p.set('supplier', supplier);
  if (valFilter === 'unvalued') p.set('onlyUnvalued', 'true');
  if (valFilter === 'valued') p.set('onlyValued', 'true');
  return p.toString();
}

async function loadCommercialistaRimanenze(forceRefresh = false, { silent = false } = {}) {
  const cutoffInput = $('#commrim-cutoff');
  if (cutoffInput && !cutoffInput.value) {
    cutoffInput.value = new Date().toISOString().slice(0, 10);
  }
  const tbody = $('#commrim-tbody');
  const g26Body = $('#commrim-g26-tbody');
  if (!silent && !lastCommRimData) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="9">Caricamento commesse senza saldo (2025+)...</td></tr>';
    if (g26Body) g26Body.innerHTML = '<tr><td colspan="11">Caricamento Giacenza 26...</td></tr>';
    commRimSelectedKeys.clear();
    updateCommRimBulkButton();
  } else {
    const liveEl = $('#commrim-live-status');
    if (liveEl) liveEl.textContent = '🔄 Aggiornamento in corso...';
  }

  try {
    const qs = buildCommRimQueryParams();
    const url = `/api/hub/commercialista-rimanenze?${qs}${forceRefresh ? '&refresh=true' : ''}`;
    const data = await api(url);
    lastCommRimData = data;
    renderCommercialistaRimanenze(data);
    if (!forceRefresh && !silent && data?.summary?.live_stale) {
      setTimeout(() => {
        const viewEl = $('#view-commercialista-rimanenze');
        if (viewEl && !viewEl.classList.contains('hidden') && !commRimEditKey && commRimSelectedKeys.size === 0) {
          loadCommercialistaRimanenze(false, { silent: true });
        }
      }, 4500);
    }
  } catch (err) {
    if (!silent) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="error-msg">${escapeHtml(err.message)}</td></tr>`;
      if (g26Body) g26Body.innerHTML = '';
    }
  }
}

function renderCommRimSummary(data) {
  const s = data.summary || {};
  const sumEl = $('#commrim-summary');
  if (sumEl) {
    sumEl.innerHTML = `
      <div class="summary-card"><div class="summary-label">Totale Rimanenze Complessivo</div><div class="summary-val">${fmtEur(s.totale_complessivo_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Commesse senza Saldo 2025+ (${fmtNumIt(s.commesse_count)} righe OF)</div><div class="summary-val">${fmtEur(s.commesse_valore_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Magazzino Giacenza 26 (${fmtNumIt(s.g26_count)})</div><div class="summary-val">${fmtEur(s.g26_valore_eur)}</div></div>
      <div class="summary-card"><div class="summary-label">Da valorizzare (€ 0)</div><div class="summary-val" style="color:${(s.totale_da_valorizzare || 0) > 0 ? '#f59e0b' : '#22c55e'}">${fmtNumIt(s.totale_da_valorizzare)} <span style="font-size:11px;font-weight:400">(Comm: ${fmtNumIt(s.commesse_da_valorizzare)} · G26: ${fmtNumIt(s.g26_da_valorizzare)})</span></div></div>
    `;
  }

  const isCommRow = (r) => r.row_type === 'COMMESSA_OF' || r.row_type === 'COMMESSA_GIACENZA';
  const rows = data.rows || [];
  const commRows = rows.filter(isCommRow);
  const g26Rows = rows.filter(r => r.row_type === 'GIACENZA_26');
  const commLabel = $('#commrim-commesse-label');
  if (commLabel) {
    const commSum = commRows.reduce((acc, r) => acc + (Number(r.valore_totale) || 0), 0);
    commLabel.textContent = `${fmtNumIt(commRows.length)} righe OF · ${fmtEur(commSum)}`;
  }
  const g26Label = $('#commrim-g26-label');
  if (g26Label) {
    const g26Sum = g26Rows.reduce((acc, r) => acc + (Number(r.valore_totale) || 0), 0);
    g26Label.textContent = `${fmtNumIt(g26Rows.length)} articoli · ${fmtEur(g26Sum)}`;
  }

  const supSel = $('#commrim-supplier');
  if (supSel && Array.isArray(data.suppliers)) {
    const curVal = supSel.value || '';
    const opts = ['<option value="">Tutti i fornitori</option>'];
    for (const sup of data.suppliers) {
      opts.push(`<option value="${escapeHtml(sup)}"${sup === curVal ? ' selected' : ''}>${escapeHtml(sup)}</option>`);
    }
    supSel.innerHTML = opts.join('');
    if (curVal && data.suppliers.includes(curVal)) supSel.value = curVal;
  }

  const liveEl = $('#commrim-live-status');
  if (liveEl) {
    if (s.live_synced_at) {
      const dt = new Date(s.live_synced_at);
      const hhmm = dt.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
      const autoMsg = (s.auto_archived_count || 0) > 0
        ? ` · ✅ ${s.auto_archived_count} spostate auto in Storico (saldo rilevato)`
        : '';
      liveEl.textContent = `🟢 Live Giobby (${hhmm})${autoMsg}`;
    } else {
      liveEl.textContent = '🔄 Sincronizzazione live Giobby in corso...';
    }
  }
}

function removeCommRimKeysLocally(removedKeySet) {
  if (!lastCommRimData || !Array.isArray(lastCommRimData.rows)) return;
  const kept = [];
  let removedCommVal = 0;
  let removedCommCount = 0;
  let removedCommUnval = 0;

  for (const r of lastCommRimData.rows) {
    const rk = String(r.item_key || '').toUpperCase();
    const ck = String(r.commessa_key || '').toUpperCase();
    if ((r.row_type === 'COMMESSA_OF' || r.row_type === 'COMMESSA_GIACENZA') && (removedKeySet.has(rk) || (ck && removedKeySet.has(ck)))) {
      removedCommCount++;
      removedCommVal += Number(r.valore_totale) || 0;
      if (r.senza_valore) removedCommUnval++;
      commRimSelectedKeys.delete(r.item_key);
      continue;
    }
    kept.push(r);
  }

  lastCommRimData.rows = kept;
  lastCommRimData.total_filtered = kept.length;
  if (lastCommRimData.summary) {
    const s = lastCommRimData.summary;
    s.commesse_count = Math.max(0, (s.commesse_count || 0) - removedCommCount);
    s.commesse_valore_eur = Math.max(0, Math.round(((s.commesse_valore_eur || 0) - removedCommVal) * 100) / 100);
    s.commesse_da_valorizzare = Math.max(0, (s.commesse_da_valorizzare || 0) - removedCommUnval);
    s.totale_complessivo_eur = Math.round(((s.commesse_valore_eur || 0) + (s.g26_valore_eur || 0)) * 100) / 100;
    s.totale_da_valorizzare = (s.commesse_da_valorizzare || 0) + (s.g26_da_valorizzare || 0);
    s.totale_voci = kept.length;
  }

  updateCommRimBulkButton();
  renderCommRimSummary(lastCommRimData);
  renderCommercialistaRimanenze(lastCommRimData, { summaryAlreadyRendered: true });
}

function renderCommercialistaRimanenze(data, { summaryAlreadyRendered = false } = {}) {
  if (!summaryAlreadyRendered) renderCommRimSummary(data);

  const sec = $('#commrim-section')?.value || 'all';
  $('#commrim-commesse-card')?.classList.toggle('hidden', sec === 'g26');
  $('#commrim-g26-card')?.classList.toggle('hidden', sec === 'commesse');

  const rows = data.rows || [];
  const tbody = $('#commrim-tbody');
  const g26Body = $('#commrim-g26-tbody');

  // 1. Tabella Commesse dal 2025 senza Saldo (OF)
  if (tbody) {
    const commEntries = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].row_type === 'COMMESSA_OF' || rows[i].row_type === 'COMMESSA_GIACENZA') commEntries.push({ r: rows[i], idx: i });
    }
    if (commEntries.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9">Nessuna commessa trovata con i filtri selezionati.</td></tr>';
    } else {
      const html = [];
      for (let pos = 0; pos < commEntries.length; pos++) {
        const { r, idx } = commEntries[pos];
        const isChecked = commRimSelectedKeys.has(r.item_key);
        const statusBadge = r.senza_valore
          ? '<span class="badge-err">Da valorizzare</span>'
          : `<span class="badge-ok">${escapeHtml(r.fonte_valore)}${r.rettificato ? ' ✏️' : ''}</span>`;
        const notaSub = r.nota
          ? (r.doc_url
              ? `<div style="font-size:11px;margin-top:2px"><a href="${escapeHtml(r.doc_url)}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline">${escapeHtml(r.nota)}</a></div>`
              : `<div style="font-size:11px;color:var(--text-muted);margin-top:2px">${escapeHtml(r.nota)}</div>`)
          : '';
        const ofLinkHtml = r.of_link
          ? (r.of_link.giobby_url
              ? `<a class="commrim-doc-chip is-of" href="${escapeHtml(r.of_link.giobby_url)}" target="_blank" rel="noopener">OF ${escapeHtml(r.of_link.numero)}${r.of_link.data ? ` (${escapeHtml(fmtDateIt(r.of_link.data))})` : ''}</a>`
              : `<span class="commrim-doc-chip is-of">OF ${escapeHtml(r.of_link.numero)}</span>`)
          : '';
        const ftaLinksHtml = (r.fta_links || []).map(f => {
          const lbl = `FTA ${f.numero} (${fmtEur(f.totale)})`;
          return f.giobby_url
            ? `<a class="commrim-doc-chip" href="${escapeHtml(f.giobby_url)}" target="_blank" rel="noopener" title="${escapeHtml(f.fornitore)} - ${escapeHtml(fmtDateIt(f.data))}">${escapeHtml(lbl)}</a>`
            : `<span class="commrim-doc-chip">${escapeHtml(lbl)}</span>`;
        }).join('');
        const extraDocLinkHtml = (r.doc_url && r.nota && !(r.fta_links || []).some(f => f.giobby_url === r.doc_url))
          ? `<a class="commrim-doc-chip" href="${escapeHtml(r.doc_url)}" target="_blank" rel="noopener">${escapeHtml(r.nota)}</a>`
          : '';
        const docCellHtml = (ofLinkHtml + ftaLinksHtml + extraDocLinkHtml)
          ? `<div class="commrim-docs-cell">${ofLinkHtml}${ftaLinksHtml}${extraDocLinkHtml}</div>`
          : escapeHtml(r.dettaglio_doc || '-');
        const rowStyle = isChecked ? ' style="background:rgba(245,158,11,0.16);box-shadow:inset 3px 0 0 #f59e0b"' : '';
        const supplierText = escapeHtml(r.fornitore || '-');

        html.push(`
          <tr data-item-key="${escapeHtml(r.item_key)}"${rowStyle}>
            <td><input class="commrim-row-check" data-idx="${idx}" type="checkbox" ${isChecked ? 'checked' : ''} style="width:auto" /></td>
            <td style="color:var(--text-muted);font-size:12px">${fmtNumIt(pos + 1)}</td>
            <td style="white-space:nowrap"><strong>${escapeHtml(r.codice)}</strong></td>
            <td>${escapeHtml(r.descrizione)}</td>
            <td><div class="commrim-supplier-text" title="${supplierText}">${supplierText}</div></td>
            <td style="white-space:nowrap"><strong>${fmtEur(r.valore_totale)}</strong></td>
            <td>${statusBadge}${notaSub}</td>
            <td>${docCellHtml}</td>
            <td style="white-space:nowrap">
              <button class="btn-ghost commrim-edit-btn" data-idx="${idx}" type="button" style="padding:4px 8px;font-size:12px">
                ${r.senza_valore ? '💶 Valorizza' : '✏️ Rettifica'}
              </button>
              <button class="btn-ghost commrim-storico-btn" data-idx="${idx}" type="button" title="Sposta direttamente in Storico AI" style="padding:4px 8px;font-size:12px">📦 Sposta in Storico</button>
            </td>
          </tr>
        `);

        if (commRimEditKey === `${r.row_type}:${r.item_key}`) {
          html.push(`
            <tr style="background:rgba(255,255,255,0.04)">
              <td colspan="9">
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 0">
                  <strong style="font-size:12px">Valorizza: ${escapeHtml(r.codice)}</strong>
                  <input id="commrim-ed-val" type="number" step="0.01" placeholder="Valore OF / commessa (€)" value="${r.valore_totale || ''}" style="max-width:190px" />
                  <input id="commrim-ed-nota" type="text" placeholder="Nota per commercialista (es. FTA 123 del ...)..." value="${escapeHtml(r.nota || '')}" style="min-width:220px;flex:1" />
                  <input id="commrim-ed-doc-url" type="hidden" value="${escapeHtml(r.doc_url || '')}" />
                  <button class="btn-primary commrim-save-btn" data-idx="${idx}" type="button">💾 Salva</button>
                  <button class="btn-ghost commrim-cancel-btn" type="button">Annulla</button>
                </div>
                <div id="commrim-val-search-box" style="margin-top:8px;padding:10px;border-radius:8px;background:rgba(0,0,0,0.22);border:1px solid rgba(255,255,255,0.08)">
                  <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px">
                    <strong style="font-size:12px">🔎 Ricerca Corrispondenze (Fatture Fornitore / Elettroniche Giobby, OC, Materiali + Q.tà)</strong>
                    <input id="commrim-val-q" type="search" placeholder="Cerca per codice, OC, cliente, fornitore, materiale, q.tà, n° fattura..." style="min-width:260px;flex:1;font-size:12px" />
                    <button class="btn-ghost commrim-val-search-btn" data-idx="${idx}" type="button" style="padding:4px 10px;font-size:12px">🔍 Cerca</button>
                    <button class="btn-ghost commrim-val-live-btn" data-idx="${idx}" type="button" style="padding:4px 10px;font-size:12px">🌐 Cerca Live Giobby</button>
                  </div>
                  <div id="commrim-val-search-results" style="font-size:12px;color:var(--text-muted)">Ricerca automatica in corso per ${escapeHtml(r.codice)} (${escapeHtml(r.descrizione)})...</div>
                </div>
              </td>
            </tr>
          `);
        }
      }
      tbody.innerHTML = html.join('');
    }
  }

  // 2. Tabella Magazzino Giacenza 26 (G26)
  if (g26Body) {
    const g26Entries = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].row_type === 'GIACENZA_26') g26Entries.push({ r: rows[i], idx: i });
    }
    if (g26Entries.length === 0) {
      g26Body.innerHTML = '<tr><td colspan="11">Nessun articolo Giacenza 26 trovato con i filtri selezionati.</td></tr>';
    } else {
      const html = [];
      for (let pos = 0; pos < g26Entries.length; pos++) {
        const { r, idx } = g26Entries[pos];
        const statusBadge = r.senza_valore
          ? '<span class="badge-err">Da valorizzare</span>'
          : `<span class="badge-ok">${escapeHtml(r.fonte_valore)}${r.rettificato ? ' ✏️' : ''}</span>`;
        const notaSub = r.nota
          ? (r.doc_url
              ? `<div style="font-size:11px;margin-top:2px"><a href="${escapeHtml(r.doc_url)}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline">${escapeHtml(r.nota)}</a></div>`
              : `<div style="font-size:11px;color:var(--text-muted);margin-top:2px">${escapeHtml(r.nota)}</div>`)
          : '';
        html.push(`
          <tr>
            <td style="color:var(--text-muted);font-size:12px">${fmtNumIt(pos + 1)}</td>
            <td><strong>${escapeHtml(r.codice)}</strong></td>
            <td>${escapeHtml(r.descrizione)}</td>
            <td style="font-size:12px">${escapeHtml(r.categoria || '-')}</td>
            <td style="font-size:12px">${escapeHtml(r.fornitore || '-')}</td>
            <td>${escapeHtml(r.um || '-')}</td>
            <td>${fmtNumIt(r.quantita)}</td>
            <td>${fmtEur(r.prezzo_unitario)}</td>
            <td><strong>${fmtEur(r.valore_totale)}</strong></td>
            <td>${statusBadge}${notaSub}</td>
            <td style="white-space:nowrap">
              <button class="btn-ghost commrim-edit-btn" data-idx="${idx}" type="button" style="padding:4px 8px;font-size:12px">
                ${r.senza_valore ? '💶 Valorizza' : '✏️ Rettifica'}
              </button>
            </td>
          </tr>
        `);

        if (commRimEditKey === `${r.row_type}:${r.item_key}`) {
          html.push(`
            <tr style="background:rgba(255,255,255,0.04)">
              <td colspan="11">
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 0">
                  <strong style="font-size:12px">Imposta prezzo unitario G26: ${escapeHtml(r.codice)}</strong>
                  <input id="commrim-ed-val" type="number" step="0.01" placeholder="Prezzo unitario €" value="${r.prezzo_unitario || ''}" style="max-width:190px" />
                  <input id="commrim-ed-nota" type="text" placeholder="Nota per commercialista..." value="${escapeHtml(r.nota || '')}" style="min-width:220px;flex:1" />
                  <button class="btn-primary commrim-save-btn" data-idx="${idx}" type="button">💾 Salva</button>
                  <button class="btn-ghost commrim-cancel-btn" type="button">Annulla</button>
                </div>
              </td>
            </tr>
          `);
        }
      }
      g26Body.innerHTML = html.join('');
    }
  }
}

$('#commrim-check-all')?.addEventListener('change', (e) => {
  if (!lastCommRimData) return;
  const checked = Boolean(e.target.checked);
  for (const r of (lastCommRimData.rows || [])) {
    if (r.row_type !== 'COMMESSA_OF' && r.row_type !== 'COMMESSA_GIACENZA') continue;
    if (checked) commRimSelectedKeys.add(r.item_key);
    else commRimSelectedKeys.delete(r.item_key);
  }
  updateCommRimBulkButton();
  renderCommercialistaRimanenze(lastCommRimData, { summaryAlreadyRendered: true });
});

$('#commrim-tbody')?.addEventListener('change', (e) => {
  const chk = e.target.closest('.commrim-row-check');
  if (!chk || !lastCommRimData) return;
  const r = (lastCommRimData.rows || [])[Number(chk.dataset.idx)];
  if (!r) return;
  const tr = chk.closest('tr');
  if (chk.checked) {
    commRimSelectedKeys.add(r.item_key);
    if (tr) {
      tr.style.background = 'rgba(245,158,11,0.16)';
      tr.style.boxShadow = 'inset 3px 0 0 #f59e0b';
    }
  } else {
    commRimSelectedKeys.delete(r.item_key);
    if (tr) {
      tr.style.background = '';
      tr.style.boxShadow = '';
    }
  }
  updateCommRimBulkButton();
});

$('#commrim-bulk-storico-btn')?.addEventListener('click', async () => {
  if (!lastCommRimData || commRimSelectedKeys.size === 0) return;
  const selectedRows = (lastCommRimData.rows || []).filter(
    r => (r.row_type === 'COMMESSA_OF' || r.row_type === 'COMMESSA_GIACENZA') && commRimSelectedKeys.has(r.item_key)
  );
  if (selectedRows.length === 0) return;
  const btn = $('#commrim-bulk-storico-btn');
  if (btn) btn.disabled = true;
  try {
    await api('/api/hub/commercialista-rimanenze/sposta-storico-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: selectedRows.map(r => ({
          item_key: r.item_key,
          commessa_key: r.commessa_key || r.codice,
          codice: r.codice,
          cliente: r.descrizione
        }))
      })
    });
    const movedSet = new Set();
    for (const r of selectedRows) {
      movedSet.add(String(r.item_key || '').toUpperCase());
      if (r.commessa_key) movedSet.add(String(r.commessa_key).toUpperCase());
    }
    const checkAll = $('#commrim-check-all');
    if (checkAll) checkAll.checked = false;
    removeCommRimKeysLocally(movedSet);
  } catch (err) {
    alert(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// Funzioni Drive Multi-PC spostate in /drive-bridge.js

async function openCommRimCompareDrivePdfModal(year, folder, name) {
  const modal = $('#commrim-compare-modal');
  const body = $('#commrim-compare-body');
  const title = $('#commrim-compare-title');
  if (!modal || !body || !lastCommRimSearchData) return;
  const r = lastCommRimSearchRow;
  const ofDoc = (lastCommRimSearchData.of_docs || [])[0] || r?.of_link || {};
  const ofMats = lastCommRimSearchData.of_materials || [];
  if (title) title.textContent = `⚖️ Confronto Visivo: ODA ${ofDoc.numero || '-'} vs PDF Drive (${name})`;

  const ofRowsHtml = ofMats.length > 0
    ? ofMats.map(m => `
        <tr>
          <td><strong>${fmtNumIt(m.qty)}</strong> ${escapeHtml(m.uom || '')}</td>
          <td>${escapeHtml(m.description)}</td>
          <td style="white-space:nowrap">${m.total_est > 0 ? fmtEur(m.total_est) : '-'}</td>
        </tr>
      `).join('')
    : '<tr><td colspan="3" style="color:var(--text-muted)">Nessuna riga materiale ODA disponibile</td></tr>';

  body.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1.25fr;gap:14px;align-items:start">
      <div style="border:1px solid rgba(251,191,36,0.3);border-radius:8px;padding:10px;background:rgba(251,191,36,0.04)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px">
          <strong style="color:#fbbf24">📄 ODA ${escapeHtml(ofDoc.numero || '-')} (${escapeHtml(fmtDateIt(ofDoc.data))})</strong>
          ${ofDoc.giobby_url ? `<a href="${escapeHtml(ofDoc.giobby_url)}" target="_blank" rel="noopener" style="color:#fbbf24;text-decoration:underline;font-size:12px">Apri ODA su Giobby ↗</a>` : ''}
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">
          Fornitore: <strong>${escapeHtml(ofDoc.fornitore || r?.fornitore || '-')}</strong> · Cliente: <strong>${escapeHtml(r?.descrizione || '-')}</strong> (${escapeHtml(r?.codice || '-')})
        </div>
        <div class="table-wrap" style="max-height:58vh;overflow:auto">
          <table class="data-table">
            <thead><tr><th>Q.tà</th><th>Descrizione ODA</th><th>Stima List.</th></tr></thead>
            <tbody>${ofRowsHtml}</tbody>
          </table>
        </div>
      </div>
      <div style="border:1px solid rgba(56,189,248,0.3);border-radius:8px;padding:10px;background:rgba(56,189,248,0.04)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <strong style="color:#38bdf8">📄 ${escapeHtml(name)}</strong>
          <button id="commrim-drive-newtab-btn" class="btn-ghost" type="button" style="padding:2px 8px;font-size:11px">Apri in nuova scheda ↗</button>
        </div>
        <div id="commrim-drive-pdf-frame-wrap" style="height:62vh;display:flex;align-items:center;justify-content:center;color:var(--text-muted)">Caricamento PDF...</div>
      </div>
    </div>
  `;
  modal.classList.remove('hidden');

  try {
    const blobUrl = await fetchDriveFileBlobUrl(year, folder, name);
    const wrap = $('#commrim-drive-pdf-frame-wrap');
    if (wrap) {
      wrap.innerHTML = `<iframe src="${blobUrl}" style="width:100%;height:100%;border:none;border-radius:6px;background:#fff"></iframe>`;
    }
    $('#commrim-drive-newtab-btn')?.addEventListener('click', () => window.open(blobUrl, '_blank', 'noopener'));
  } catch (err) {
    const wrap = $('#commrim-drive-pdf-frame-wrap');
    if (wrap) {
      if (err?.drivePayload?.code === 'FORBIDDEN' || state?.user?.role !== 'ADMIN') {
        wrap.innerHTML = `<div style="text-align:center;padding:16px;max-width:420px"><div class="badge-err" style="display:inline-block">${escapeHtml(err.message || 'Solo Admin può accedere ai documenti Drive tramite AI.')}</div></div>`;
        return;
      }
      const searchUrl = buildGoogleDriveSearchUrl(name, err?.drivePayload?.driveFolderId);
      wrap.innerHTML = `
        <div style="text-align:center;padding:16px;max-width:420px">
          <div class="badge-err" style="display:inline-block;margin-bottom:10px">${escapeHtml(err.message)}</div>
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
            Collega la cartella <code>_Client</code> del tuo Google Drive locale (qualsiasi lettera: G:\\, H:\\, ecc.) per visualizzare i PDF su questo PC.
          </div>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
            <button type="button" id="commrim-drive-connect-inline-btn" class="btn-primary" style="font-size:12px">📁 Collega Drive di questo PC</button>
            <a href="${escapeHtml(searchUrl)}" target="_blank" rel="noopener" class="btn-ghost" style="font-size:12px;text-decoration:none">🌐 Cerca su Drive Web ↗</a>
          </div>
        </div>
      `;
      wrap.querySelector('#commrim-drive-connect-inline-btn')?.addEventListener('click', () => {
        openDriveConnectModal({
          year,
          folder,
          name,
          driveFolderId: err?.drivePayload?.driveFolderId || DEFAULT_DRIVE_FOLDER_ID,
          errorMsg: err.message,
          onConnected: () => openCommRimCompareDrivePdfModal(year, folder, name)
        });
      });
    }
  }
}

async function loadCommRimValSearch(r, { query = '', live = false } = {}) {
  const resBox = $('#commrim-val-search-results');
  if (!resBox || !r) return;
  resBox.innerHTML = live ? '🌐 Ricerca live sulle fatture Giobby in corso...' : '🔎 Ricerca corrispondenze in corso...';
  try {
    const p = new URLSearchParams();
    if (r.codice) p.set('codice', r.codice);
    if (r.descrizione) p.set('cliente', r.descrizione);
    if (r.fornitore) p.set('fornitore', r.fornitore);
    if (r.of_link?.numero) p.set('ofNumero', r.of_link.numero);
    if (query) p.set('q', query);
    if (live) p.set('live', 'true');

    const data = await api(`/api/hub/commercialista-rimanenze/cerca-valore?${p.toString()}`);
    lastCommRimSearchData = data;
    lastCommRimSearchRow = r;
    const ocHtml = (data.oc_docs || []).map(o =>
      o.giobby_url
        ? `<a href="${escapeHtml(o.giobby_url)}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline;margin-right:10px">OC ${escapeHtml(o.numero)} (${fmtDateIt(o.data)})</a>`
        : `<span style="margin-right:10px">OC ${escapeHtml(o.numero)}</span>`
    ).join('');
    const ofHtml = (data.of_docs || []).map(o =>
      o.giobby_url
        ? `<a href="${escapeHtml(o.giobby_url)}" target="_blank" rel="noopener" style="color:#fbbf24;text-decoration:underline;margin-right:10px">OF ${escapeHtml(o.numero)} (${fmtEur(o.totale)})</a>`
        : `<span style="margin-right:10px">OF ${escapeHtml(o.numero)}</span>`
    ).join('');

    const ofMats = data.of_materials || [];
    const ofMatHtml = ofMats.length > 0
      ? `<div style="margin:6px 0;padding:6px 8px;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.2);border-radius:6px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:4px">
            <strong style="color:#fbbf24">Righe ODA Giobby (${ofMats.length}):</strong>
            ${data.estimated_listino_total > 0
              ? `<button class="btn-ghost commrim-apply-val-btn" data-val="${data.estimated_listino_total}" data-nota="Stima da listino acquisti (${escapeHtml(r.codice)})" type="button" style="padding:2px 8px;font-size:11px;border-color:#22c55e;color:#4ade80">📋 Usa stima listino: ${fmtEur(data.estimated_listino_total)}</button>`
              : ''}
          </div>
          ${ofMats.slice(0, 8).map(m => `<div style="font-size:11px;color:var(--text-muted)">• <strong>OF ${escapeHtml(m.of_numero)}</strong>: <strong>${fmtNumIt(m.qty)} ${escapeHtml(m.uom || '')}</strong> — ${escapeHtml(m.description)} ${m.total_est > 0 ? `<span style="color:#4ade80">(stima ${fmtEur(m.total_est)})</span>` : ''}</div>`).join('')}
        </div>`
      : '';

    const mats = data.materials || [];
    const matHtml = mats.length > 0
      ? `<div style="margin:6px 0;padding:6px 8px;background:rgba(255,255,255,0.03);border-radius:6px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:4px">
            <strong>Materiali Commessa (${mats.length}):</strong>
            ${data.estimated_listino_total > 0
              ? `<button class="btn-ghost commrim-apply-val-btn" data-val="${data.estimated_listino_total}" data-nota="Stima da listino acquisti (${escapeHtml(r.codice)})" type="button" style="padding:2px 8px;font-size:11px;border-color:#22c55e;color:#4ade80">📋 Usa stima listino: ${fmtEur(data.estimated_listino_total)}</button>`
              : ''}
          </div>
          ${mats.slice(0, 8).map(m => `<div style="font-size:11px;color:var(--text-muted)">• <strong>${fmtNumIt(m.qty)} ${escapeHtml(m.uom || '')}</strong> — ${escapeHtml(m.description)} ${m.total_est > 0 ? `<span style="color:#4ade80">(stima ${fmtEur(m.total_est)})</span>` : ''}</div>`).join('')}
        </div>`
      : '';

    const ftas = data.fta_matches || [];
    const ftaHtml = ftas.length === 0
      ? '<div style="color:#f59e0b;margin-top:6px">Nessuna fattura fornitore trovata con questi criteri. Prova a cercare un termine libero (es. fornitore, materiale o importo) o clicca <strong>🌐 Cerca Live Giobby</strong>.</div>'
      : `<div style="max-height:260px;overflow:auto;margin-top:6px;display:flex;flex-direction:column;gap:6px">
          ${ftas.map((f, fIdx) => {
            const hasQuota = Number(f.quota_commessa) > 0;
            const valToUse = hasQuota ? f.quota_commessa : (f.imponibile > 0 ? f.imponibile : 0);
            const badges = (f.match_reasons || []).map(mr => `<span class="badge" style="background:rgba(56,189,248,0.16);color:#38bdf8;font-size:10px">${escapeHtml(mr)}</span>`).join(' ');
            const cumBadge = f.is_cumulativa ? '<span class="badge" style="background:rgba(245,158,11,0.18);color:#fbbf24;font-size:10px">Fattura Cumulativa</span>' : '';
            const diffsHtml = (f.diffs || []).length > 0
              ? (f.diffs || []).map(df => {
                  const col = df.level === 'warn' ? '#f87171' : '#fbbf24';
                  const icon = df.level === 'warn' ? '⚠️' : 'ℹ️';
                  return `<div style="font-size:11px;color:${col};margin-top:2px">${icon} ${escapeHtml(df.label)}</div>`;
                }).join('')
              : '<div style="font-size:11px;color:#4ade80;margin-top:2px">✅ Nessuna differenza rilevata rispetto all\'ODA</div>';
            return `
              <div style="padding:6px 8px;border-radius:6px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">
                <div style="flex:1;min-width:240px">
                  <div>
                    <a href="${escapeHtml(f.giobby_url)}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline;font-weight:600">FTA ${escapeHtml(f.numero)}</a>
                    <span style="margin-left:6px">${escapeHtml(fmtDateIt(f.data))}</span>
                    <strong style="margin-left:6px">${escapeHtml(f.fornitore)}</strong>
                    <span style="margin-left:6px">${cumBadge} ${badges}</span>
                  </div>
                  ${f.riferimento ? `<div style="font-size:11px;color:var(--text-muted)">Rif: ${escapeHtml(f.riferimento)}</div>` : ''}
                  ${f.estratto_righe ? `<div style="font-size:11px;color:#94a3b8;margin-top:2px">${escapeHtml(f.estratto_righe)}</div>` : ''}
                  ${diffsHtml}
                </div>
                <div style="text-align:right;white-space:nowrap">
                  ${hasQuota
                    ? `<div style="color:#4ade80">Quota commessa: <strong>${fmtEur(f.quota_commessa)}</strong></div><div style="font-size:11px;color:var(--text-muted)">Imponibile FTA tot.: ${fmtEur(f.imponibile)}</div>`
                    : `<div>Imponibile: <strong>${valToUse > 0 ? fmtEur(valToUse) : 'n.d.'}</strong></div>`}
                  <div style="font-size:11px;color:var(--text-muted)">Totale doc.: ${fmtEur(f.totale)}</div>
                  <div style="display:flex;gap:4px;justify-content:flex-end;margin-top:4px;flex-wrap:wrap">
                    <button class="btn-ghost commrim-compare-btn" data-fidx="${fIdx}" type="button" style="padding:3px 8px;font-size:11px">⚖️ Confronta</button>
                    ${valToUse > 0 ? `<button class="btn-primary commrim-apply-val-btn" data-val="${valToUse}" data-url="${escapeHtml(f.giobby_url || '')}" data-nota="${escapeHtml(`FTA ${f.numero} del ${fmtDateIt(f.data)} (${f.fornitore})${hasQuota ? ' [Quota commessa]' : ''}`)}" type="button" style="padding:3px 8px;font-size:11px">✅ ${hasQuota ? 'Applica Quota' : 'Applica Imponibile'} ${fmtEur(valToUse)}</button>` : ''}
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>`;

    const driveFiles = data.drive_files || [];
    const driveHtml = driveFiles.length > 0
      ? `<div style="margin:6px 0;padding:6px 8px;background:rgba(56,189,248,0.08);border:1px solid rgba(56,189,248,0.2);border-radius:6px">
          <strong style="color:#38bdf8">📁 File nella cartella Drive (${escapeHtml((data.drive_folders || []).join(', '))}):</strong>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">${driveFiles.slice(0, 15).map(df => `<span style="display:inline-flex;align-items:center;gap:2px"><button type="button" class="btn-ghost commrim-open-drive-btn" data-year="${escapeHtml(df.year)}" data-folder="${escapeHtml(df.folder)}" data-name="${escapeHtml(df.name)}" style="padding:2px 8px;font-size:11px;color:#38bdf8;border-color:rgba(56,189,248,0.35)">📄 ${escapeHtml(df.name)}</button><button type="button" class="btn-ghost commrim-compare-drive-btn" data-year="${escapeHtml(df.year)}" data-folder="${escapeHtml(df.folder)}" data-name="${escapeHtml(df.name)}" title="Affianca PDF all'ODA" style="padding:2px 6px;font-size:11px">⚖️</button></span>`).join('')}</div>
        </div>`
      : '';

    resBox.innerHTML = `
      <div style="margin-bottom:4px">${ocHtml || '<span style="color:var(--text-muted)">Nessun OC collegato</span>'} ${ofHtml}</div>
      ${driveHtml}
      ${ofMatHtml}
      ${matHtml}
      ${ftaHtml}
    `;
  } catch (err) {
    resBox.innerHTML = `<span class="badge-err">${escapeHtml(err.message)}</span>`;
  }
}

function openCommRimCompareModal(fIdx) {
  const modal = $('#commrim-compare-modal');
  const body = $('#commrim-compare-body');
  const title = $('#commrim-compare-title');
  if (!modal || !body || !lastCommRimSearchData) return;

  const f = (lastCommRimSearchData.fta_matches || [])[Number(fIdx)];
  const r = lastCommRimSearchRow;
  if (!f || !r) return;

  const ofDoc = (lastCommRimSearchData.of_docs || [])[0] || r.of_link || {};
  const ofMats = lastCommRimSearchData.of_materials || [];
  const ftaRows = Array.isArray(f.row_details) ? f.row_details : [];
  const hasQuota = Number(f.quota_commessa) > 0;
  const valToUse = hasQuota ? f.quota_commessa : (f.imponibile > 0 ? f.imponibile : 0);

  if (title) {
    title.textContent = `⚖️ Confronto Visivo: ${r.codice} (${r.descrizione}) — ODA ${ofDoc.numero || '-'} vs FTA ${f.numero}`;
  }

  const ofTokens = new Set(
    ofMats.flatMap(m => String(m.description || '').toLowerCase().replace(/[^a-z0-9/\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4))
  );
  const cToks = String(r.descrizione || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4);

  const ofRowsHtml = ofMats.length > 0
    ? ofMats.map(m => `
        <tr>
          <td><strong>${fmtNumIt(m.qty)}</strong> ${escapeHtml(m.uom || '')}</td>
          <td>${escapeHtml(m.description)}</td>
          <td style="white-space:nowrap">${m.total_est > 0 ? fmtEur(m.total_est) : '-'}</td>
        </tr>
      `).join('')
    : '<tr><td colspan="3" style="color:var(--text-muted)">Nessuna riga materiale ODA disponibile</td></tr>';

  const ftaRowsHtml = ftaRows.length > 0
    ? ftaRows.map(rd => {
        const dStr = String(rd.d || '');
        const dLow = dStr.toLowerCase();
        const isDiscount = /^sconto\/maggiorazione/i.test(dStr);
        const isRif = /^(rif\.?|d\.?d\.?t\.?)/i.test(dStr);
        const matchClient = isRif && (cToks.some(t => dLow.includes(t)) || (r.codice && dLow.includes(String(r.codice).toLowerCase())));
        let hitCount = 0;
        for (const t of ofTokens) { if (dLow.includes(t)) hitCount++; }
        const matchProd = !isDiscount && !isRif && hitCount >= 2;
        const rowBg = matchClient
          ? 'background:rgba(245,158,11,0.18);'
          : (matchProd ? 'background:rgba(34,197,94,0.14);' : (isDiscount ? 'color:var(--text-muted);font-size:11px;' : ''));
        return `
          <tr style="${rowBg}">
            <td style="white-space:nowrap">${rd.q != null ? fmtNumIt(rd.q) : '-'} ${escapeHtml(rd.u || '')}</td>
            <td>${escapeHtml(dStr)}</td>
            <td style="white-space:nowrap">${rd.p != null ? fmtEur(rd.p) : '-'}</td>
            <td style="white-space:nowrap">${rd.t != null ? fmtEur(rd.t) : '-'}</td>
          </tr>
        `;
      }).join('')
    : `<tr><td colspan="4" style="font-size:12px;color:var(--text-muted)">${escapeHtml(f.row_text || 'Dettaglio righe non disponibile')}</td></tr>`;

  const diffsHtml = (f.diffs || []).length > 0
    ? (f.diffs || []).map(df => `<span class="badge" style="margin-right:6px;background:${df.level === 'warn' ? 'rgba(239,68,68,0.18)' : 'rgba(245,158,11,0.18)'};color:${df.level === 'warn' ? '#f87171' : '#fbbf24'}">${df.level === 'warn' ? '⚠️' : 'ℹ️'} ${escapeHtml(df.label)}</span>`).join('')
    : '<span class="badge-ok">✅ Nessuna differenza rilevata rispetto all\'ODA</span>';

  body.innerHTML = `
    <div style="margin-bottom:10px;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.03);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
      <div>${diffsHtml}</div>
      ${valToUse > 0 ? `<button id="commrim-compare-apply-btn" class="btn-primary" type="button">✅ ${hasQuota ? 'Applica Quota' : 'Applica Imponibile'} ${fmtEur(valToUse)}</button>` : ''}
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(440px,1fr));gap:14px;align-items:start">
      <div style="border:1px solid rgba(251,191,36,0.3);border-radius:8px;padding:10px;background:rgba(251,191,36,0.04)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px">
          <strong style="color:#fbbf24">📄 ODA ${escapeHtml(ofDoc.numero || '-')} (${escapeHtml(fmtDateIt(ofDoc.data))})</strong>
          ${ofDoc.giobby_url ? `<a href="${escapeHtml(ofDoc.giobby_url)}" target="_blank" rel="noopener" style="color:#fbbf24;text-decoration:underline;font-size:12px">Apri ODA su Giobby ↗</a>` : ''}
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">
          Fornitore: <strong>${escapeHtml(ofDoc.fornitore || r.fornitore || '-')}</strong> · Cliente: <strong>${escapeHtml(r.descrizione)}</strong> (${escapeHtml(r.codice)})
        </div>
        <div class="table-wrap" style="max-height:420px;overflow:auto">
          <table class="data-table">
            <thead><tr><th>Q.tà</th><th>Descrizione ODA</th><th>Stima List.</th></tr></thead>
            <tbody>${ofRowsHtml}</tbody>
          </table>
        </div>
      </div>

      <div style="border:1px solid rgba(56,189,248,0.3);border-radius:8px;padding:10px;background:rgba(56,189,248,0.04)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px">
          <strong style="color:#38bdf8">🧾 Fattura ${escapeHtml(f.numero)} (${escapeHtml(fmtDateIt(f.data))})</strong>
          ${f.giobby_url ? `<a href="${escapeHtml(f.giobby_url)}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:underline;font-size:12px">Apri Fattura su Giobby ↗</a>` : ''}
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">
          Fornitore: <strong>${escapeHtml(f.fornitore)}</strong> · Imponibile: <strong>${f.imponibile > 0 ? fmtEur(f.imponibile) : 'n.d.'}</strong> · Totale: ${fmtEur(f.totale)}
          ${hasQuota ? `<div style="color:#4ade80;margin-top:2px">Quota commessa estratta: <strong>${fmtEur(f.quota_commessa)}</strong></div>` : ''}
        </div>
        <div class="table-wrap" style="max-height:420px;overflow:auto">
          <table class="data-table">
            <thead><tr><th>Q.tà</th><th>Descrizione Fattura</th><th>Prezzo</th><th>Importo</th></tr></thead>
            <tbody>${ftaRowsHtml}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  $('#commrim-compare-apply-btn')?.addEventListener('click', () => {
    const valInp = $('#commrim-ed-val');
    const notaInp = $('#commrim-ed-nota');
    const urlInp = $('#commrim-ed-doc-url');
    if (valInp) valInp.value = String(valToUse);
    if (notaInp) notaInp.value = `FTA ${f.numero} del ${fmtDateIt(f.data)} (${f.fornitore})${hasQuota ? ' [Quota commessa]' : ''}`;
    if (urlInp) urlInp.value = f.giobby_url || '';
    modal.classList.add('hidden');
  });

  modal.classList.remove('hidden');
}

async function handleCommRimTableClick(e) {
  const storicoBtn = e.target.closest('.commrim-storico-btn');
  if (storicoBtn && lastCommRimData) {
    const r = (lastCommRimData.rows || [])[Number(storicoBtn.dataset.idx)];
    if (!r) return;
    storicoBtn.disabled = true;
    try {
      await api('/api/hub/commercialista-rimanenze/sposta-storico', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          item_key: r.item_key,
          commessa_key: r.commessa_key || r.codice,
          codice: r.codice,
          cliente: r.descrizione
        })
      });
      const movedSet = new Set([String(r.item_key || '').toUpperCase()]);
      if (r.commessa_key) movedSet.add(String(r.commessa_key).toUpperCase());
      removeCommRimKeysLocally(movedSet);
    } catch (err) {
      storicoBtn.disabled = false;
      alert(err.message);
    }
    return;
  }
  const valSearchBtn = e.target.closest('.commrim-val-search-btn');
  if (valSearchBtn && lastCommRimData) {
    const r = (lastCommRimData.rows || [])[Number(valSearchBtn.dataset.idx)];
    if (r) loadCommRimValSearch(r, { query: $('#commrim-val-q')?.value?.trim() || '', live: false });
    return;
  }
  const valLiveBtn = e.target.closest('.commrim-val-live-btn');
  if (valLiveBtn && lastCommRimData) {
    const r = (lastCommRimData.rows || [])[Number(valLiveBtn.dataset.idx)];
    if (r) loadCommRimValSearch(r, { query: $('#commrim-val-q')?.value?.trim() || '', live: true });
    return;
  }
  const openDriveBtn = e.target.closest('.commrim-open-drive-btn');
  if (openDriveBtn) {
    openDriveFileWithAuth(openDriveBtn.dataset.year, openDriveBtn.dataset.folder, openDriveBtn.dataset.name)
      .catch(err => alert(err.message));
    return;
  }
  const compareDriveBtn = e.target.closest('.commrim-compare-drive-btn');
  if (compareDriveBtn) {
    openCommRimCompareDrivePdfModal(compareDriveBtn.dataset.year, compareDriveBtn.dataset.folder, compareDriveBtn.dataset.name);
    return;
  }
  const compareBtn = e.target.closest('.commrim-compare-btn');
  if (compareBtn) {
    openCommRimCompareModal(compareBtn.dataset.fidx);
    return;
  }
  const applyValBtn = e.target.closest('.commrim-apply-val-btn');
  if (applyValBtn) {
    const valInp = $('#commrim-ed-val');
    const notaInp = $('#commrim-ed-nota');
    const urlInp = $('#commrim-ed-doc-url');
    if (valInp) valInp.value = applyValBtn.dataset.val || '';
    if (notaInp && applyValBtn.dataset.nota) notaInp.value = applyValBtn.dataset.nota;
    if (urlInp) urlInp.value = applyValBtn.dataset.url || '';
    return;
  }
  const editBtn = e.target.closest('.commrim-edit-btn');
  if (editBtn && lastCommRimData) {
    const r = (lastCommRimData.rows || [])[Number(editBtn.dataset.idx)];
    if (!r) return;
    const k = `${r.row_type}:${r.item_key}`;
    commRimEditKey = commRimEditKey === k ? null : k;
    renderCommercialistaRimanenze(lastCommRimData, { summaryAlreadyRendered: true });
    if (commRimEditKey === k && (r.row_type === 'COMMESSA_OF' || r.row_type === 'COMMESSA_GIACENZA')) {
      loadCommRimValSearch(r, { live: false });
    }
    return;
  }
  if (e.target.closest('.commrim-cancel-btn')) {
    commRimEditKey = null;
    if (lastCommRimData) renderCommercialistaRimanenze(lastCommRimData, { summaryAlreadyRendered: true });
    return;
  }
  const saveBtn = e.target.closest('.commrim-save-btn');
  if (saveBtn && lastCommRimData) {
    const r = (lastCommRimData.rows || [])[Number(saveBtn.dataset.idx)];
    if (!r) return;
    const val = $('#commrim-ed-val')?.value;
    const nota = $('#commrim-ed-nota')?.value?.trim() || '';
    const docUrl = $('#commrim-ed-doc-url')?.value?.trim() || '';
    if (val === '' || val == null || Number(val) < 0) {
      alert('Inserisci un importo valido (>= 0).');
      return;
    }
    try {
      const numVal = Math.round(Number(val) * 100) / 100;
      const isComm = r.row_type === 'COMMESSA_OF' || r.row_type === 'COMMESSA_GIACENZA';
      const oldTot = Number(r.valore_totale) || 0;
      const wasUnvalued = Boolean(r.senza_valore);

      if (isComm) {
        await api('/api/hub/commercialista-rimanenze/valore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ item_key: r.item_key, valore_eur: numVal, nota, doc_url: docUrl })
        });
        r.prezzo_unitario = numVal;
        r.valore_totale = numVal;
        r.fonte_valore = 'Rettifica Manuale';
      } else {
        await api('/api/hub/inventario-bilancio/rettifica', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storageCode: r.magazzino_cod || 'G26',
            itemCode: r.codice,
            prezzoUnitario: numVal,
            note: nota
          })
        });
        r.prezzo_unitario = numVal;
        r.valore_totale = Math.round((Number(r.quantita) || 0) * numVal * 100) / 100;
        r.fonte_valore = 'Rettifica Manuale';
      }

      r.senza_valore = !(r.valore_totale > 0);
      r.rettificato = true;
      r.nota = nota;
      if (docUrl) r.doc_url = docUrl;

      if (lastCommRimData.summary) {
        const s = lastCommRimData.summary;
        const deltaEur = (r.valore_totale || 0) - oldTot;
        const deltaUnval = (r.senza_valore ? 1 : 0) - (wasUnvalued ? 1 : 0);
        if (isComm) {
          s.commesse_valore_eur = Math.round(((s.commesse_valore_eur || 0) + deltaEur) * 100) / 100;
          s.commesse_da_valorizzare = Math.max(0, (s.commesse_da_valorizzare || 0) + deltaUnval);
        } else {
          s.g26_valore_eur = Math.round(((s.g26_valore_eur || 0) + deltaEur) * 100) / 100;
          s.g26_da_valorizzare = Math.max(0, (s.g26_da_valorizzare || 0) + deltaUnval);
        }
        s.totale_complessivo_eur = Math.round(((s.commesse_valore_eur || 0) + (s.g26_valore_eur || 0)) * 100) / 100;
        s.totale_da_valorizzare = (s.commesse_da_valorizzare || 0) + (s.g26_da_valorizzare || 0);
      }

      // Se è attivo il filtro "Solo da valorizzare (€ 0)" e ora la riga è valorizzata, la rimuove dalla vista in memoria
      if ($('#commrim-val-filter')?.value === 'unvalued' && !r.senza_valore) {
        const idx = Number(saveBtn.dataset.idx);
        if (idx >= 0) lastCommRimData.rows.splice(idx, 1);
      }

      commRimEditKey = null;
      renderCommercialistaRimanenze(lastCommRimData);
    } catch (err) {
      alert(err.message);
    }
  }
}

$('#commrim-tbody')?.addEventListener('click', handleCommRimTableClick);
$('#commrim-g26-tbody')?.addEventListener('click', handleCommRimTableClick);

$('#commrim-refresh-btn')?.addEventListener('click', () => loadCommercialistaRimanenze(true));
$('#commrim-section')?.addEventListener('change', () => loadCommercialistaRimanenze(false));
$('#commrim-supplier')?.addEventListener('change', () => loadCommercialistaRimanenze(false));
$('#commrim-val-filter')?.addEventListener('change', () => loadCommercialistaRimanenze(false));
$('#commrim-search')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') loadCommercialistaRimanenze(false);
});
$('#commrim-export-xlsx')?.addEventListener('click', async () => {
  try {
    const qs = buildCommRimQueryParams();
    const cut = ($('#commrim-cutoff')?.value || 'oggi').replace(/[^0-9-]/g, '');
    await downloadCsvWithAuth(`/api/hub/commercialista-rimanenze/export.xlsx?${qs}`, `rimanenze_commercialista_${cut}.xlsx`);
  } catch (err) {
    alert(err.message);
  }
});
