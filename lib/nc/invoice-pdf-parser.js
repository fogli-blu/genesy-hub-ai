import zlib from 'node:zlib';
import { extractWarehouseArticles } from './print.js';

function parseItNumber(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim().replace(/[€\s]/g, '');
  if (!s) return null;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^-?\d+,\d+$/.test(s)) {
    s = s.replace(',', '.');
  } else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
    s = s.replace(/,/g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function toIsoFromItDate(dmy) {
  const m = String(dmy || '').match(/(\d{2})[\/-](\d{2})[\/-](\d{4})/);
  if (!m) return '';
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function parseCMapStream(cmapText) {
  const cmap = new Map();
  let codeBytes = 1;
  const csMatch = cmapText.match(/begincodespacerange[\s\S]*?<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/);
  if (csMatch) {
    codeBytes = Math.max(1, Math.ceil(csMatch[1].length / 2));
  }

  for (const blk of cmapText.split('beginbfrange').slice(1)) {
    const sec = blk.split('endbfrange')[0];
    // Form 1: <start> <end> <target>
    const rxDirect = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let rm;
    while ((rm = rxDirect.exec(sec)) !== null) {
      const start = parseInt(rm[1], 16);
      const end = parseInt(rm[2], 16);
      let target = parseInt(rm[3], 16);
      for (let c = start; c <= end; c++) {
        cmap.set(c, String.fromCodePoint(target++));
      }
    }
    // Form 2: <start> <end> [<t1> <t2> ...]
    const rxArr = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/g;
    while ((rm = rxArr.exec(sec)) !== null) {
      const start = parseInt(rm[1], 16);
      const end = parseInt(rm[2], 16);
      const targets = Array.from(rm[3].matchAll(/<([0-9a-fA-F]+)>/g)).map(x =>
        String.fromCodePoint(parseInt(x[1], 16))
      );
      for (let c = start; c <= end && c - start < targets.length; c++) {
        cmap.set(c, targets[c - start]);
      }
    }
  }

  for (const blk of cmapText.split('beginbfchar').slice(1)) {
    const sec = blk.split('endbfchar')[0];
    const rxChar = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let cm;
    while ((cm = rxChar.exec(sec)) !== null) {
      const code = parseInt(cm[1], 16);
      const hexTarget = cm[2];
      let out = '';
      for (let i = 0; i < hexTarget.length; i += 4) {
        const cp = parseInt(hexTarget.slice(i, i + 4), 16);
        if (!Number.isNaN(cp)) out += String.fromCodePoint(cp);
      }
      cmap.set(code, out);
    }
  }

  return { cmap, codeBytes };
}

function decodePdfLiteralBytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\\') {
      i++;
      const ch = str[i];
      if (ch === 'n') bytes.push(10);
      else if (ch === 'r') bytes.push(13);
      else if (ch === 't') bytes.push(9);
      else if (ch === 'b') bytes.push(8);
      else if (ch === 'f') bytes.push(12);
      else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && str[i + 1] === '\n') i++;
      } else if (/[0-7]/.test(ch || '')) {
        let oct = ch;
        if (/[0-7]/.test(str[i + 1] || '')) oct += str[++i];
        if (/[0-7]/.test(str[i + 1] || '')) oct += str[++i];
        bytes.push(parseInt(oct, 8));
      } else if (ch !== undefined) {
        bytes.push(ch.charCodeAt(0));
      }
    } else {
      bytes.push(str.charCodeAt(i) & 0xff);
    }
  }
  return bytes;
}

function mapBytesWithCMap(bytes, fontInfo) {
  if (!fontInfo || !fontInfo.cmap || fontInfo.cmap.size === 0) {
    return bytes.map(b => String.fromCharCode(b)).join('');
  }
  const step = fontInfo.codeBytes || 1;
  let out = '';
  for (let i = 0; i < bytes.length; i += step) {
    let code = 0;
    for (let j = 0; j < step && i + j < bytes.length; j++) {
      code = (code << 8) | bytes[i + j];
    }
    out += fontInfo.cmap.has(code) ? fontInfo.cmap.get(code) : String.fromCharCode(code & 0xff);
  }
  return out;
}

function extractPdfObjects(pdfBuffer) {
  const raw = pdfBuffer.toString('latin1');
  const objRx = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
  const objs = new Map();
  let m;

  while ((m = objRx.exec(raw)) !== null) {
    const id = Number(m[1]);
    const body = m[2];
    let streamBuf = null;
    let streamText = null;
    const sIdx = body.indexOf('stream');
    const eIdx = body.lastIndexOf('endstream');
    if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
      let p = m.index + m[0].indexOf('stream') + 6;
      if (pdfBuffer[p] === 0x0d) p++;
      if (pdfBuffer[p] === 0x0a) p++;
      let absEnd = m.index + m[0].lastIndexOf('endstream');
      if (pdfBuffer[absEnd - 1] === 0x0a) absEnd--;
      if (pdfBuffer[absEnd - 1] === 0x0d) absEnd--;
      const slice = pdfBuffer.subarray(p, Math.max(p, absEnd));
      if (/\/FlateDecode\b/.test(body)) {
        try {
          streamBuf = zlib.inflateSync(slice);
        } catch (_) {
          streamBuf = slice;
        }
      } else {
        streamBuf = slice;
      }
      streamText = streamBuf.toString('latin1');
    }
    objs.set(id, { body, streamText });

    if (body.includes('/ObjStm') && streamText) {
      const firstMatch = body.match(/\/First\s+(\d+)/);
      if (firstMatch) {
        const first = Number(firstMatch[1]);
        const headerTokens = streamText.slice(0, first).trim().split(/\s+/).map(Number);
        const dataPart = streamText.slice(first);
        for (let i = 0; i < headerTokens.length; i += 2) {
          const subId = headerTokens[i];
          const offset = headerTokens[i + 1];
          const nextOffset = i + 3 < headerTokens.length ? headerTokens[i + 3] : dataPart.length;
          if (!Number.isNaN(subId) && !Number.isNaN(offset)) {
            objs.set(subId, { body: dataPart.slice(offset, nextOffset), streamText: null });
          }
        }
      }
    }
  }
  return objs;
}

function buildFontInfoMap(objs) {
  const fontByObjId = new Map();
  for (const [id, o] of objs) {
    const tu = o.body.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (tu) {
      const cmapObj = objs.get(Number(tu[1]));
      if (cmapObj?.streamText) {
        fontByObjId.set(id, parseCMapStream(cmapObj.streamText));
      }
    }
  }
  return fontByObjId;
}

function resolvePageFontMap(pageObj, objs, fontByObjId) {
  const map = new Map();
  const visited = new Set();

  const scanResourceBody = resBody => {
    if (!resBody) return;
    const fRx = /\/([a-zA-Z0-9_+-]+)\s+(\d+)\s+0\s+R/g;
    let fm;
    while ((fm = fRx.exec(resBody)) !== null) {
      const targetId = Number(fm[2]);
      if (fontByObjId.has(targetId) && !map.has(fm[1])) {
        map.set(fm[1], fontByObjId.get(targetId));
      }
    }
  };

  let cur = pageObj;
  while (cur) {
    const resRef = cur.body.match(/\/Resources\s+(\d+)\s+0\s+R/);
    if (resRef) {
      const rid = Number(resRef[1]);
      if (!visited.has(rid)) {
        visited.add(rid);
        const rObj = objs.get(rid);
        scanResourceBody(rObj?.body);
        const fontDictRef = rObj?.body?.match(/\/Font\s+(\d+)\s+0\s+R/);
        if (fontDictRef) scanResourceBody(objs.get(Number(fontDictRef[1]))?.body);
      }
    } else {
      const inlineFont = cur.body.match(/\/Font\s*<<([\s\S]*?)>>/);
      if (inlineFont) scanResourceBody(inlineFont[1]);
    }
    const parentRef = cur.body.match(/\/Parent\s+(\d+)\s+0\s+R/);
    cur = parentRef ? objs.get(Number(parentRef[1])) : null;
  }

  // Fallback global map if page-level didn't list a font name
  if (map.size === 0) {
    for (const [, o] of objs) {
      scanResourceBody(o.body);
    }
  }
  return map;
}

function applyMatrixPoint(m, x, y) {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5]
  };
}

function mulMatrices(a, b) {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5]
  ];
}

function lexPdfContentStream(streamText) {
  const tokens = [];
  const len = streamText.length;
  let i = 0;

  while (i < len) {
    const ch = streamText[i];
    if (ch <= ' ') {
      i++;
      continue;
    }
    if (ch === '%') {
      while (i < len && streamText[i] !== '\n' && streamText[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      let depth = 1;
      const start = ++i;
      while (i < len && depth > 0) {
        if (streamText[i] === '\\') {
          i += 2;
          continue;
        }
        if (streamText[i] === '(') depth++;
        else if (streamText[i] === ')') depth--;
        i++;
      }
      tokens.push({ type: 'lit', val: streamText.slice(start, Math.max(start, i - 1)) });
      continue;
    }
    if (ch === '<') {
      if (streamText[i + 1] === '<') {
        tokens.push({ type: 'op', val: '<<' });
        i += 2;
        continue;
      }
      const end = streamText.indexOf('>', i + 1);
      if (end === -1) break;
      tokens.push({ type: 'hex', val: streamText.slice(i + 1, end).replace(/\s+/g, '') });
      i = end + 1;
      continue;
    }
    if (ch === '>') {
      if (streamText[i + 1] === '>') {
        tokens.push({ type: 'op', val: '>>' });
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (ch === '[') {
      const startIdx = tokens.length;
      tokens.push({ type: 'arr_start' });
      i++;
      void startIdx;
      continue;
    }
    if (ch === ']') {
      tokens.push({ type: 'arr_end' });
      i++;
      continue;
    }
    if (ch === '/') {
      const start = ++i;
      while (i < len && streamText[i] > ' ' && !'()<>[]{}/%'.includes(streamText[i])) i++;
      tokens.push({ type: 'name', val: streamText.slice(start, i) });
      continue;
    }
    const start = i;
    while (i < len && streamText[i] > ' ' && !'()<>[]{}/%'.includes(streamText[i])) i++;
    const word = streamText.slice(start, i);
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      tokens.push({ type: 'num', val: Number(word) });
    } else if (word) {
      tokens.push({ type: 'op', val: word });
    }
  }
  return tokens;
}

function decodeStringToken(tok, currentFont) {
  if (!tok) return '';
  if (tok.type === 'lit') {
    return mapBytesWithCMap(decodePdfLiteralBytes(tok.val), currentFont);
  }
  if (tok.type === 'hex') {
    const bytes = [];
    for (let i = 0; i < tok.val.length; i += 2) {
      bytes.push(parseInt(tok.val.slice(i, i + 2), 16));
    }
    return mapBytesWithCMap(bytes, currentFont);
  }
  return '';
}

function parseStreamRuns(streamText, pageFontMap, pageNum) {
  const runs = [];
  const rawTokens = lexPdfContentStream(streamText);
  const stack = [];
  let inArray = false;
  let arrItems = [];

  let ctm = [1, 0, 0, 1, 0, 0];
  const gStack = [];
  let currentFont = null;
  let fontSize = 8;
  let leading = 0;
  let lineX = 0;
  let lineY = 0;
  let x = 0;
  let y = 0;
  let textScaleX = 1;
  let textScaleY = 1;

  for (const tok of rawTokens) {
    if (tok.type === 'arr_start') {
      inArray = true;
      arrItems = [];
      continue;
    }
    if (tok.type === 'arr_end') {
      inArray = false;
      stack.push({ type: 'arr', items: arrItems });
      continue;
    }
    if (inArray) {
      arrItems.push(tok);
      continue;
    }
    if (tok.type !== 'op') {
      stack.push(tok);
      continue;
    }

    const op = tok.val;
    if (op === 'q') {
      gStack.push({ ctm: [...ctm], currentFont, fontSize });
    } else if (op === 'Q') {
      if (gStack.length > 0) {
        const g = gStack.pop();
        ctm = g.ctm;
        currentFont = g.currentFont;
        fontSize = g.fontSize;
      }
    } else if (op === 'cm' && stack.length >= 6) {
      const m = stack.slice(-6).map(t => Number(t.val) || 0);
      ctm = mulMatrices(m, ctm);
    } else if (op === 'BT') {
      lineX = 0;
      lineY = 0;
      x = 0;
      y = 0;
      textScaleX = 1;
      textScaleY = 1;
    } else if (op === 'TL' && stack.length >= 1) {
      leading = Number(stack[stack.length - 1].val) || 0;
    } else if (op === 'Tf' && stack.length >= 2) {
      const nameTok = stack[stack.length - 2];
      const sizeTok = stack[stack.length - 1];
      if (nameTok?.type === 'name') {
        currentFont = pageFontMap.get(nameTok.val) || currentFont;
      }
      fontSize = Number(sizeTok?.val) || fontSize;
    } else if (op === 'Tm' && stack.length >= 6) {
      const args = stack.slice(-6).map(t => Number(t.val) || 0);
      textScaleX = Math.hypot(args[0], args[1]) || 1;
      textScaleY = Math.hypot(args[2], args[3]) || 1;
      lineX = args[4];
      lineY = args[5];
      x = lineX;
      y = lineY;
    } else if ((op === 'Td' || op === 'TD') && stack.length >= 2) {
      const tx = Number(stack[stack.length - 2].val) || 0;
      const ty = Number(stack[stack.length - 1].val) || 0;
      if (op === 'TD') leading = -ty;
      lineX += tx * textScaleX;
      lineY += ty * textScaleY;
      x = lineX;
      y = lineY;
    } else if (op === 'T*') {
      lineY -= leading * textScaleY;
      x = lineX;
      y = lineY;
    } else if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') {
      if (op === "'" || op === '"') {
        lineY -= leading * textScaleY;
        x = lineX;
        y = lineY;
      }
      const arg = stack[stack.length - 1];
      let txt = '';
      if (arg?.type === 'arr') {
        for (const item of arg.items) {
          if (item.type === 'lit' || item.type === 'hex') {
            txt += decodeStringToken(item, currentFont);
          } else if (item.type === 'num' && item.val < -180 && !txt.endsWith(' ')) {
            // Spaziatura kerning negativa ampia in TJ spesso separa parole in Crystal Reports
            txt += ' ';
          }
        }
      } else {
        txt = decodeStringToken(arg, currentFont);
      }

      if (txt.length > 0) {
        const effSize = fontSize * (textScaleY || 1);
        const pt = applyMatrixPoint(ctm, x, y);
        const estWidth = txt.length * effSize * 0.48;
        runs.push({
          page: pageNum,
          x: Math.round(pt.x * 10) / 10,
          y: Math.round(pt.y * 10) / 10,
          fontSize: effSize,
          txt,
          estWidth
        });
        x += estWidth;
      }
    }

    stack.length = 0;
  }
  return runs;
}

export function extractPositionedTextFromPdfBuffer(pdfBuffer) {
  const buf = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
  const objs = extractPdfObjects(buf);
  const fontByObjId = buildFontInfoMap(objs);

  const pageEntries = [];
  for (const [id, o] of objs) {
    if (/\/Type\s*\/Page\b/.test(o.body) && !/\/Type\s*\/Pages\b/.test(o.body)) {
      pageEntries.push({ id, obj: o });
    }
  }
  pageEntries.sort((a, b) => a.id - b.id);

  const pages = [];
  if (pageEntries.length > 0) {
    pageEntries.forEach((p, idx) => {
      const pageFontMap = resolvePageFontMap(p.obj, objs, fontByObjId);
      const contentIds = [];
      const arrMatch = p.obj.body.match(/\/Contents\s*\[([^\]]+)\]/);
      if (arrMatch) {
        for (const r of arrMatch[1].matchAll(/(\d+)\s+0\s+R/g)) {
          contentIds.push(Number(r[1]));
        }
      } else {
        const singleMatch = p.obj.body.match(/\/Contents\s+(\d+)\s+0\s+R/);
        if (singleMatch) contentIds.push(Number(singleMatch[1]));
      }
      // Unisce tutti i content stream della stessa pagina per preservare stato testo, font e array TJ spezzati ai bordi
      const combinedStream = contentIds
        .map(cid => objs.get(cid)?.streamText || '')
        .filter(Boolean)
        .join('\n');
      const runs = combinedStream.includes('BT')
        ? parseStreamRuns(combinedStream, pageFontMap, idx + 1)
        : [];
      pages.push(groupRunsIntoRows(runs, idx + 1));
    });
  } else {
    const globalFontMap = resolvePageFontMap({ body: '' }, objs, fontByObjId);
    const combinedStream = Array.from(objs.values())
      .map(o => o.streamText || '')
      .filter(s => s.includes('BT') || s.includes('TJ') || s.includes('Tj'))
      .join('\n');
    const runs = combinedStream ? parseStreamRuns(combinedStream, globalFontMap, 1) : [];
    pages.push(groupRunsIntoRows(runs, 1));
  }

  return pages;
}

function groupRunsIntoRows(runs, pageNum) {
  let isYDownwards = false;
  if (runs && runs.length >= 6) {
    const hasWebCoords = runs.some(r => r.y > 850);
    const HEADER_RX = /mittente|destinatario|codice\s*sdi|data\s*ricezione|fattura|spettabile|cedente|committente|td\d{2}/i;
    const FOOTER_RX = /pagament|totale|imponibile|aliquota|dati\s*di\s*riepilogo|documento\s*di\s*trasporto|ddt|riba|iban/i;
    let hSum = 0, hCount = 0;
    let fSum = 0, fCount = 0;
    for (const r of runs) {
      if (HEADER_RX.test(r.txt)) { hSum += r.y; hCount++; }
      if (FOOTER_RX.test(r.txt)) { fSum += r.y; fCount++; }
    }
    if (hCount > 0 && fCount > 0) {
      isYDownwards = (hSum / hCount) < (fSum / fCount);
    } else if (hasWebCoords) {
      isYDownwards = true;
    }
  }
  const sorted = [...runs].sort((a, b) => (isYDownwards ? a.y - b.y : b.y - a.y) || a.x - b.x);
  const rows = [];
  for (const r of sorted) {
    let row = rows.find(rw => Math.abs(rw.y - r.y) <= 2.5);
    if (!row) {
      row = { page: pageNum, y: r.y, rawRuns: [] };
      rows.push(row);
    }
    row.rawRuns.push(r);
  }

  return rows.map(row => {
    row.rawRuns.sort((a, b) => a.x - b.x);
    const cells = [];
    for (const run of row.rawRuns) {
      const prev = cells[cells.length - 1];
      if (!prev) {
        cells.push({
          x: run.x,
          endX: run.x + run.estWidth,
          fontSize: run.fontSize,
          text: run.txt
        });
      } else {
        const gap = run.x - prev.endX;
        const mergeThreshold = Math.max(2.5, Math.min(prev.fontSize, run.fontSize) * 0.55);
        if (gap <= mergeThreshold) {
          const needsSpace = gap > 1.2 && !prev.text.endsWith(' ') && !run.txt.startsWith(' ');
          prev.text += (needsSpace ? ' ' : '') + run.txt;
          prev.endX = Math.max(prev.endX, run.x + run.estWidth);
        } else {
          cells.push({
            x: run.x,
            endX: run.x + run.estWidth,
            fontSize: run.fontSize,
            text: run.txt
          });
        }
      }
    }
    const cleanCells = cells
      .map(c => ({ x: c.x, text: c.text.replace(/\s+/g, ' ').trim() }))
      .filter(c => c.text.length > 0);
    return {
      page: row.page,
      y: row.y,
      cells: cleanCells,
      lineText: cleanCells.map(c => c.text).join(' ')
    };
  });
}

function normalizeShortDdt(ddtRef) {
  const digits = String(ddtRef || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.length >= 6 && /^2\d0+/.test(digits)) {
    return digits.slice(2).replace(/^0+/, '') || digits;
  }
  return digits.replace(/^0+/, '') || digits;
}

function parseSpadaCourtesyInvoice(rawPages, fileName = '', fullText = '') {
  const supplier_name = 'SPADA E GARDINI & C. SNC';

  let invoice_number = '';
  let invoice_date = '';

  const mInv = fullText.match(/FATTURA\s+([0-9\/]+)\s+(\d{2}\/\d{2}\/\d{4})/i);
  if (mInv) {
    invoice_number = mInv[1].trim();
    const dParts = mInv[2].split('/');
    invoice_date = `${dParts[2]}-${dParts[1]}-${dParts[0]}`;
  } else if (fileName) {
    const fnMatch = fileName.match(/(\d{2}-\d{3,})\s+(\d{2}-\d{2}-\d{4})/);
    if (fnMatch) {
      invoice_number = fnMatch[1].replace('-', '/');
      const dParts = fnMatch[2].split('-');
      invoice_date = `${dParts[2]}-${dParts[1]}-${dParts[0]}`;
    }
  }

  // Ordina i fogli: trova "1/2" prima di "2/2"
  const sheets = [...rawPages].sort((a, b) => {
    const a1 = a.some(l => l.lineText.includes('1/2'));
    const b1 = b.some(l => l.lineText.includes('1/2'));
    return a1 ? -1 : b1 ? 1 : 0;
  });

  const items = [];
  let currentDdt = '';
  let currentDdtDate = '';
  let currentRef = '';
  let pendingNotes = [];

  sheets.forEach((page, pageIdx) => {
    const lines = [...page].sort((a, b) => a.y - b.y);

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const txt = l.lineText;

      const ddtMatch = txt.match(/D\.d\.T\.\s+N\.\s*([0-9]+)\s+(\d{2}\.\d{2}\.\d{4})/i);
      if (ddtMatch) {
        currentDdt = ddtMatch[1].trim();
        const dp = ddtMatch[2].split('.');
        currentDdtDate = `${dp[2]}-${dp[1]}-${dp[0]}`;
        continue;
      }

      const rifMatch = txt.match(/RIF\.?\s*([A-ZÀ-Ù0-9\s\/\(\)._-]+)/i);
      if (rifMatch) {
        currentRef = rifMatch[1].trim();
        continue;
      }

      const hasUom = l.cells.some(c => /^(ML\.?|MQ\.?|NR\.?|PZ\.?)$/i.test(c.text) || /^\d+[,\.]\d+\s+(ML|MQ|NR|PZ)\.?$/i.test(c.text));
      const hasPrice = l.cells.some(c => /^\d+[,\.]\d{2}$/.test(c.text));

      if (hasUom && hasPrice && l.y >= 855 && l.y <= 1150) {
        const codeCell = l.cells.find(c => c.x < 100);
        const descCell = l.cells.find(c => c.x >= 100 && c.x < 280);

        let qty = null;
        let uom = 'ML';
        let unitPrice = null;
        let rowTotal = null;

        for (const c of l.cells) {
          const t = c.text;
          const qm = t.match(/^(\d+[,\.]\d+)\s*(ML|MQ|NR|PZ)?\.?$/i);
          if (qm && c.x >= 280 && c.x < 360) {
            qty = parseFloat(qm[1].replace(',', '.'));
            if (qm[2]) uom = qm[2].toUpperCase();
          } else if (/^(ML|MQ|NR|PZ)\.?$/i.test(t) && c.x >= 320 && c.x < 360) {
            uom = t.replace('.', '').toUpperCase();
          } else if (c.x >= 370 && c.x < 420 && /^\d+[,\.]\d{2}$/.test(t)) {
            unitPrice = parseFloat(t.replace(',', '.'));
          } else if (c.x >= 500 && c.x < 550 && /^\d+[,\.]\d{2}$/.test(t)) {
            rowTotal = parseFloat(t.replace(',', '.'));
          }
        }

        const supplierItemCode = codeCell ? codeCell.text.trim() : '';
        const desc = descCell ? descCell.text.trim() : '';
        const notesStr = pendingNotes.join(' ').trim();

        const fullDesc = [desc, notesStr].filter(Boolean).join(' ');
        const raw_commessa_lines = currentRef ? [currentRef] : [];

        items.push({
          row_index: items.length,
          ddt_ref: currentDdt,
          ddt_short: currentDdt,
          ddt_date: currentDdtDate,
          of_ref: '',
          supplier_item_code: supplierItemCode,
          description: fullDesc,
          quantity: qty,
          uom,
          list_price: unitPrice,
          discount_pct: 0,
          unit_price: unitPrice,
          total_price: rowTotal,
          raw_commessa_lines,
          reference_text: [currentRef, currentDdt ? `DDT ${currentDdt}` : '', fullDesc, supplierItemCode].filter(Boolean).join(' ')
        });

        pendingNotes = [];
        continue;
      }

      if (l.y >= 855 && l.y <= 1150 && !txt.includes('COD.ARTICOLO') && !txt.includes('TOTALE MERCE')) {
        pendingNotes.push(txt);
      }
    }
  });

  return {
    file_name: fileName,
    invoice_number,
    invoice_date,
    supplier_name,
    items
  };
}

export function parseFatturaPaXml(xmlString, fileName = '') {
  const cedenteMatch = xmlString.match(/<CedentePrestatore>[\s\S]*?<\/CedentePrestatore>/i);
  let supplierName = '';
  if (cedenteMatch) {
    const denMatch = cedenteMatch[0].match(/<Denominazione>([^<]+)<\/Denominazione>/i);
    if (denMatch) supplierName = denMatch[1].trim();
    else {
      const nomeMatch = cedenteMatch[0].match(/<Nome>([^<]+)<\/Nome>/i);
      const cognomeMatch = cedenteMatch[0].match(/<Cognome>([^<]+)<\/Cognome>/i);
      if (nomeMatch || cognomeMatch) {
        supplierName = `${nomeMatch ? nomeMatch[1] : ''} ${cognomeMatch ? cognomeMatch[1] : ''}`.trim();
      }
    }
  }

  let invoiceNumber = '';
  let invoiceDate = '';
  const numMatch = xmlString.match(/<DatiGeneraliDocumento>[\s\S]*?<Numero>([^<]+)<\/Numero>/i);
  if (numMatch) invoiceNumber = numMatch[1].trim();
  const dateMatch = xmlString.match(/<DatiGeneraliDocumento>[\s\S]*?<Data>([^<]+)<\/Data>/i);
  if (dateMatch) invoiceDate = dateMatch[1].trim();

  let ddtRef = '';
  let ddtDate = '';
  const ddtMatch = xmlString.match(/<DatiDDT>[\s\S]*?<NumeroDDT>([^<]+)<\/NumeroDDT>(?:[\s\S]*?<DataDDT>([^<]+)<\/DataDDT>)?/i);
  if (ddtMatch) {
    ddtRef = ddtMatch[1].trim();
    if (ddtMatch[2]) ddtDate = ddtMatch[2].trim();
  }

  const items = [];
  const linesRx = /<DettaglioLinee>([\s\S]*?)<\/DettaglioLinee>/gi;
  let lMatch;
  let globalClientRef = '';

  while ((lMatch = linesRx.exec(xmlString)) !== null) {
    const lXml = lMatch[1];
    const desc = (lXml.match(/<Descrizione>([^<]+)<\/Descrizione>/i)?.[1] || '').trim();
    const isRef = /^\*|\bRIF\.|\bCOMMESSA\b/i.test(desc);
    if (isRef) {
      globalClientRef = desc.replace(/^\*|\bRIF\.?\b/gi, '').trim();
      continue;
    }

    const code = (lXml.match(/<CodiceValore>([^<]+)<\/CodiceValore>/i)?.[1] || '').trim();
    const qtyRaw = lXml.match(/<Quantita>([^<]+)<\/Quantita>/i)?.[1];
    const qty = qtyRaw ? parseFloat(qtyRaw) : null;
    const uom = (lXml.match(/<UnitaMisura>([^<]+)<\/UnitaMisura>/i)?.[1] || 'NR').trim().toUpperCase();
    const priceRaw = lXml.match(/<PrezzoUnitario>([^<]+)<\/PrezzoUnitario>/i)?.[1];
    const listPrice = priceRaw ? parseFloat(priceRaw) : null;
    const totalRaw = lXml.match(/<PrezzoTotale>([^<]+)<\/PrezzoTotale>/i)?.[1];
    const totalPrice = totalRaw ? parseFloat(totalRaw) : null;

    const discounts = [];
    const discRx = /<ScontoMaggiorazione>[\s\S]*?<Percentuale>([^<]+)<\/Percentuale>[\s\S]*?<\/ScontoMaggiorazione>/gi;
    let dm;
    while ((dm = discRx.exec(lXml)) !== null) {
      discounts.push(parseFloat(dm[1]));
    }

    let netPrice = listPrice;
    let compoundDiscount = 0;
    if (netPrice !== null && discounts.length > 0) {
      let multiplier = 1;
      for (const d of discounts) multiplier *= (1 - d / 100);
      compoundDiscount = Math.round((1 - multiplier) * 10000) / 100;
      netPrice = Math.round(netPrice * multiplier * 10000) / 10000;
    } else if (qty && totalPrice && qty > 0) {
      netPrice = Math.round((totalPrice / qty) * 10000) / 10000;
      if (listPrice && listPrice > netPrice) {
        compoundDiscount = Math.round((1 - netPrice / listPrice) * 10000) / 100;
      }
    }

    items.push({
      row_index: items.length,
      ddt_ref: ddtRef,
      ddt_date: ddtDate,
      supplier_item_code: code,
      description: desc,
      uom,
      qty,
      unit_price_list: listPrice,
      discount_pct: compoundDiscount,
      unit_price: netPrice,
      total_price: totalPrice !== null ? totalPrice : (qty && netPrice ? Math.round(qty * netPrice * 100) / 100 : null),
      reference_text: globalClientRef ? `${globalClientRef} ${ddtRef}`.trim() : ddtRef,
      raw_commessa_lines: globalClientRef ? [globalClientRef] : []
    });
  }

  return {
    file_name: fileName,
    invoice_number: invoiceNumber,
    invoice_date: invoiceDate,
    supplier_name: supplierName,
    items
  };
}

function isLikelySdiElectronicInvoicePdf(fullText) {
  const sdiIndicators = [
    /Codice\s*SDI/i,
    /TD\d{2}\b/,
    /Fattura\s+differita\s+di\s+cui\s+all['’]art\.21/i,
    /Identificativo\s+fiscale\s+ai\s+fini\s+IVA/i,
    /Linee\s+Fattura/i,
    /Terzo\s+intermediario\s+soggetto\s+emittente/i,
    /Dati\s+di\s+riepilogo\s+per\s+aliquota\s+IVA/i
  ];
  let hits = 0;
  for (const rx of sdiIndicators) {
    if (rx.test(fullText)) hits++;
  }
  return hits >= 2;
}

function parseSdiElectronicInvoice(pages, fileName = '', fullText = '') {
  const allRows = pages.flat();
  const text = allRows.map(r => r.lineText).join('\n');

  // 1. Fornitore Mittente (escludendo Parquet Romagna e intermediari)
  let supplierName = '';
  const mittMatch = text.match(/Mittente:\s*Destinatario:?\s*\n([^\n]+)/i);
  if (mittMatch) {
    supplierName = mittMatch[1].split(/\s{2,}|PARQUET\s+ROMAGNA/i)[0].trim();
  }
  if (!supplierName) {
    const suppRow = allRows.find(
      r => /\b(S\.?R\.?L\.?|S\.?N\.?C\.?|S\.?P\.?A\.?)\b/i.test(r.lineText) && !/PARQUET\s+ROMAGNA|ARCHIVIUM/i.test(r.lineText)
    );
    if (suppRow) {
      supplierName = suppRow.lineText.split(/\s{2,}|PARQUET\s+ROMAGNA/i)[0].trim();
    }
  }

  // 2. Numero e data fattura
  let invoiceNumber = '';
  let invoiceDate = '';
  const docMatch = text.match(/(?:TD\d{2}[^\n]*?)?NR\.?\s*([A-Za-z0-9\/-]+)\s+del\s+(\d{2}\/\d{2}\/\d{4})/i);
  if (docMatch) {
    invoiceNumber = docMatch[1].trim();
    const parts = docMatch[2].match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (parts) invoiceDate = `${parts[3]}-${parts[2]}-${parts[1]}`;
  }

  // 3. Documento di Trasporto (DDT)
  let ddtRef = '';
  let ddtDate = '';
  const ddtMatch = text.match(/Documento di trasporto \(DDT\)[\s\S]*?(?:Numero DDT\s+Data DDT\s*\n([A-Za-z0-9\/-]+)\s+(\d{2}\/\d{2}\/\d{4}))/i);
  if (ddtMatch) {
    ddtRef = ddtMatch[1].trim();
    const dparts = ddtMatch[2].match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (dparts) ddtDate = `${dparts[3]}-${dparts[2]}-${dparts[1]}`;
  }

  // 4. Righe fattura
  const rawItems = [];
  let currentItem = null;
  let inLines = false;

  for (let i = 0; i < allRows.length; i++) {
    const r = allRows[i];
    if (/Linee Fattura|Linea Cod\. articolo/i.test(r.lineText)) {
      inLines = true;
      continue;
    }
    if (/Documento di trasporto|Dati di riepilogo|Dati Pagamento/i.test(r.lineText)) {
      inLines = false;
    }
    if (!inLines) continue;

    const lineNumCell = r.cells.find(c => c.x <= 65 && /^\d+$/.test(c.text));
    if (lineNumCell) {
      if (currentItem) rawItems.push(currentItem);

      const isRefLine = /ARTINT\s*\*|\bRIF\.|\bCOMMESSA\b/i.test(r.lineText);
      const codeCell = r.cells.find(c => c.x > 65 && c.x < 155);
      const descCell = r.cells.find(c => c.x >= 155 && c.x < 240);
      const qtyCell = r.cells.find(c => c.x >= 240 && c.x < 320);
      const uomCell = r.cells.find(c => c.x >= 320 && c.x < 355);
      const priceCell = r.cells.find(c => c.x >= 355 && c.x < 420);
      const totalCell = r.cells.find(c => c.x >= 460 && c.x < 520);

      let qty = null;
      let uom = '';
      if (qtyCell) {
        const qm = qtyCell.text.match(/([\d\.]+)(?:\s+([A-Z]{2}))?/);
        if (qm) {
          qty = parseItNumber(qm[1]);
          if (qm[2]) uom = qm[2];
        }
      }
      if (!uom && uomCell) uom = uomCell.text.trim();

      let listPrice = null;
      const discounts = [];
      if (priceCell) {
        const pm = priceCell.text.match(/([\d\.,]+)/);
        if (pm) listPrice = parseItNumber(pm[1]);
        for (const dm of priceCell.text.matchAll(/Sconto([\d\.,]+)%/gi)) {
          const dv = parseItNumber(dm[1]);
          if (dv !== null) discounts.push(dv);
        }
      }

      const dCell = r.cells.find(c => c.x >= 400 && c.x < 460);
      if (dCell) {
        for (const dm of dCell.text.matchAll(/Sconto([\d\.,]+)%/gi)) {
          const dv = parseItNumber(dm[1]);
          if (dv !== null) discounts.push(dv);
        }
      }

      let totalPrice = null;
      if (totalCell) {
        const tm = totalCell.text.match(/([\d\.]+,\d{2})/);
        if (tm) totalPrice = parseItNumber(tm[1]);
      }

      currentItem = {
        line_num: parseInt(lineNumCell.text, 10),
        is_ref: isRefLine,
        code: codeCell ? codeCell.text.replace(/ARTINT\s*/i, '').trim() : '',
        desc_parts: descCell ? [descCell.text] : [],
        qty,
        uom,
        list_price: listPrice,
        discounts,
        total_price: totalPrice
      };
    } else if (currentItem) {
      const codeCont = r.cells.find(c => c.x > 65 && c.x < 155);
      if (codeCont) currentItem.code = (currentItem.code + ' ' + codeCont.text).trim();

      const descCont = r.cells.find(c => c.x >= 155 && c.x < 240);
      if (descCont) currentItem.desc_parts.push(descCont.text);

      const dCell = r.cells.find(c => c.x >= 400 && c.x < 460);
      if (dCell) {
        for (const dm of dCell.text.matchAll(/Sconto([\d\.,]+)%/gi)) {
          const dv = parseItNumber(dm[1]);
          if (dv !== null) currentItem.discounts.push(dv);
        }
      }
    }
  }
  if (currentItem) rawItems.push(currentItem);

  // Associa note cliente ai materiali
  const items = [];
  let globalClientRef = '';
  for (const item of rawItems) {
    const fullDesc = item.desc_parts.join(' ').trim();
    if (item.is_ref || /^\*|\bRIF\.|\bCOMMESSA\b/i.test(fullDesc) || item.code.includes('*')) {
      const refClean = (item.code + ' ' + fullDesc).replace(/ARTINT|\*|\bRIF\.?\b/gi, '').trim();
      if (refClean) globalClientRef = refClean;
      continue;
    }

    let netPrice = item.list_price;
    let compoundDiscount = 0;
    if (netPrice !== null && item.discounts.length > 0) {
      let multiplier = 1;
      for (const d of item.discounts) multiplier *= (1 - d / 100);
      compoundDiscount = Math.round((1 - multiplier) * 10000) / 100;
      netPrice = Math.round(netPrice * multiplier * 10000) / 10000;
    }

    const calculatedTotal = item.total_price !== null
      ? item.total_price
      : (item.qty && netPrice !== null ? Math.round(item.qty * netPrice * 100) / 100 : null);

    items.push({
      row_index: items.length,
      ddt_ref: ddtRef,
      ddt_date: ddtDate,
      supplier_item_code: item.code,
      description: fullDesc,
      uom: item.uom || 'NR',
      qty: item.qty,
      unit_price_list: item.list_price,
      discount_pct: compoundDiscount,
      unit_price: netPrice,
      total_price: calculatedTotal,
      reference_text: '',
      raw_commessa_lines: []
    });
  }

  if (globalClientRef) {
    items.forEach(it => {
      it.reference_text = `${globalClientRef} ${ddtRef}`.trim();
      it.raw_commessa_lines = [globalClientRef];
    });
  }

  return {
    file_name: fileName,
    invoice_number: invoiceNumber,
    invoice_date: invoiceDate,
    supplier_name: supplierName,
    items
  };
}

export function parseCourtesyInvoicePdf(pdfBuffer, fileName = '') {
  if (Buffer.isBuffer(pdfBuffer)) {
    const headStr = pdfBuffer.slice(0, 120).toString('utf8');
    if (headStr.includes('<?xml') || headStr.includes('<FatturaElettronica') || headStr.includes('<p:FatturaElettronica')) {
      return parseFatturaPaXml(pdfBuffer.toString('utf8'), fileName);
    }
  } else if (typeof pdfBuffer === 'string') {
    if (pdfBuffer.startsWith('<?xml') || pdfBuffer.includes('<FatturaElettronica') || pdfBuffer.includes('<p:FatturaElettronica')) {
      return parseFatturaPaXml(pdfBuffer, fileName);
    }
  }

  const pages = extractPositionedTextFromPdfBuffer(pdfBuffer);
  const allRows = pages.flat();
  const fullText = allRows.map(r => r.lineText).join('\n');

  if (isLikelySdiElectronicInvoicePdf(fullText)) {
    return parseSdiElectronicInvoice(pages, fileName, fullText);
  }

  if (fullText.includes('spadaegardini') || fullText.includes('SPADA E GARDINI') || /00345430409/.test(fullText)) {
    return parseSpadaCourtesyInvoice(pages, fileName, fullText);
  }

  // 1. Numero fattura e data fattura
  let invoiceNumber = '';
  let invoiceDate = '';

  const nrMatch = fullText.match(/\bNR\.?\s*([0-9]+\s*(?:\/\s*\d{4})?)\s+DEL\s+(\d{2}\/\d{2}\/\d{4})/i);
  if (nrMatch) {
    invoiceNumber = nrMatch[1].replace(/\s+/g, ' ').trim();
    invoiceDate = toIsoFromItDate(nrMatch[2]);
  } else {
    const altMatch = fullText.match(/FATTURA(?:\s+RIEPILOGATIVA)?(?:\s+N[°.]?|\s+NR\.?)?\s*([A-Z0-9\/-]+)\s+(?:DEL|DATA)\s+(\d{2}\/\d{2}\/\d{4})/i);
    if (altMatch) {
      invoiceNumber = altMatch[1].trim();
      invoiceDate = toIsoFromItDate(altMatch[2]);
    }
  }
  if (!invoiceNumber && fileName) {
    const fnMatch = fileName.match(/_(\d{6,})_(\d{2}-\d{2}-\d{4})/);
    if (fnMatch) {
      invoiceNumber = fnMatch[1];
      invoiceDate = toIsoFromItDate(fnMatch[2]);
    }
  }
  if (!invoiceDate) {
    const anyDate = fullText.match(/DEL\s+(\d{2}\/\d{2}\/\d{4})/i);
    if (anyDate) invoiceDate = toIsoFromItDate(anyDate[1]);
  }

  // 2. Fornitore mittente (escludendo destinatario Parquet Romagna e banche d'appoggio)
  let supplierName = '';
  const BANK_OR_RECIPIENT_RX = /parquet\s+romagna|banca|iban|swift|intesa\s+sanpaolo|unicredit|monte\s+dei\s+paschi|credito\s+cooperativo|bper|bpm/i;
  const LEGAL_FORM_RX = /\b([A-ZÀ-Ù0-9&'.\-\s]{3,}?\b(?:S\.?\s*R\.?\s*L\.?|S\.?\s*N\.?\s*C\.?|S\.?\s*P\.?\s*A\.?|S\.?\s*A\.?\s*S\.?)\.?)/i;
  for (let idx = 0; idx < Math.min(allRows.length, 35); idx++) {
    const r = allRows[idx];
    const line = r.lineText;
    const prevLine = idx > 0 ? allRows[idx - 1].lineText : '';
    if (BANK_OR_RECIPIENT_RX.test(line) || /banca\s+di\s+appoggio/i.test(prevLine)) continue;
    const cleanedLine = line
      .replace(/\s+\./g, '.')
      .replace(/\bSPETTABILE\b.*$/i, '')
      .trim();
    const mLine = cleanedLine.match(LEGAL_FORM_RX);
    if (mLine && mLine[1].trim().length >= 6) {
      supplierName = mLine[1].replace(/\s+/g, ' ').trim();
      break;
    }
    for (const c of r.cells) {
      if (BANK_OR_RECIPIENT_RX.test(c.text)) continue;
      if (/\b(S\.?R\.?L\.?|S\.?N\.?C\.?|S\.?P\.?A\.?|S\.?A\.?S\.?)\b/i.test(c.text) && c.text.length >= 6) {
        supplierName = c.text.trim();
        break;
      }
    }
    if (supplierName) break;
  }

  // 3. Parsing righe articoli dalle tabelle di tutte le pagine
  const UOM_RX = /^(MQ|ML|NR|PZ|KG|MC|CF|SC|MT|CORP|CORPO)$/i;
  const NUM_RX = /^-?\d{1,3}(?:\.\d{3})*(?:,\d+)?$|^-?\d+(?:[.,]\d+)?$/;
  const items = [];

  for (const pageRows of pages) {
    let headerIdx = -1;
    let umColX = 250;
    let priceColX = 415;
    let scColX = 465;
    let amountColX = 505;

    for (let i = 0; i < pageRows.length; i++) {
      const t = pageRows[i].lineText;
      if (/(ARTICOLO|DESCRIZIONE|CODICE)/i.test(t) && /(UM|Q\.?T|PREZZO|IMPORTO)/i.test(t)) {
        headerIdx = i;
        for (const c of pageRows[i].cells) {
          if (/^UM$/i.test(c.text)) umColX = c.x;
          else if (/PREZZO/i.test(c.text)) priceColX = c.x;
          else if (/^SC/i.test(c.text)) scColX = c.x;
          else if (/IMPORTO/i.test(c.text)) amountColX = c.x;
        }
        break;
      }
    }

    const startIdx = headerIdx >= 0 ? headerIdx + 1 : 0;
    let activeDdtRef = '';
    let activeDdtShort = '';
    let activeDdtDate = '';
    let pendingPreLines = [];
    let currentItem = null;

    const finalizeCurrentItem = () => {
      if (!currentItem) return;
      currentItem.reference_text = [
        currentItem.raw_commessa_lines.join(' '),
        currentItem.ddt_ref,
        currentItem.of_ref,
        currentItem.description,
        currentItem.supplier_item_code
      ]
        .filter(Boolean)
        .join(' ');
      items.push(currentItem);
      currentItem = null;
    };

    for (let i = startIdx; i < pageRows.length; i++) {
      const row = pageRows[i];
      const line = row.lineText;

      // Raggiunta area riepilogo/footer della fattura
      if (
        /^(IMPONIBILE\b|TOTALE\s+IMPONIBILE|RIEPILOGO\s+IVA|SCADENZE\b|SPESE\b|TRASPORTO\s+CLIENTI)/i.test(line) ||
        (/IMPONIBILE/i.test(line) && /SCONTO\s+INCASSO/i.test(line))
      ) {
        finalizeCurrentItem();
        break;
      }

      // Riga riferimento DDT
      const ddtMatch = line.match(/Riferimento\s+DDT\s+([A-Z0-9\/-]+)(?:\s+del\s+(\d{2}\/\d{2}\/\d{4}))?/i);
      if (ddtMatch) {
        finalizeCurrentItem();
        pendingPreLines = [];
        activeDdtRef = ddtMatch[1].trim();
        activeDdtShort = normalizeShortDdt(activeDdtRef);
        activeDdtDate = ddtMatch[2] ? toIsoFromItDate(ddtMatch[2]) : '';
        continue;
      }

      // Verifica se è una riga numerica articolo (contiene UOM + almeno 2 numeri o importo a destra)
      const rightCells = row.cells.filter(c => c.x >= umColX - 15);
      const uomCell = rightCells.find(c => UOM_RX.test(c.text));
      const numCells = rightCells.filter(c => NUM_RX.test(c.text.replace(/\s+/g, '')));

      if (
        (uomCell && numCells.length >= 2) ||
        (headerIdx >= 0 && !uomCell && numCells.length >= 4 && row.cells.some(c => c.x < umColX - 15))
      ) {
        finalizeCurrentItem();

        const leftText = row.cells
          .filter(c => c.x < umColX - 10)
          .map(c => c.text)
          .join(' ')
          .trim();

        let supplierItemCode = '';
        const extraPrefixDesc = [];
        for (const pre of pendingPreLines) {
          if (!supplierItemCode && /^[A-Z0-9\/._-]{6,}$/i.test(pre) && !/\s/.test(pre)) {
            supplierItemCode = pre;
          } else {
            extraPrefixDesc.push(pre);
          }
        }
        pendingPreLines = [];

        const uom = uomCell ? uomCell.text.toUpperCase() : '';
        const numsBeforePrice = numCells
          .filter(c => c.x < priceColX - 8)
          .map(c => ({ x: c.x, val: parseItNumber(c.text) }))
          .filter(n => n.val !== null);

        const priceCell = numCells.find(c => c.x >= priceColX - 12 && c.x < scColX - 8);
        const scCell = numCells.find(c => c.x >= scColX - 12 && c.x < amountColX - 12);
        const amountCell = [...numCells].reverse().find(c => c.x >= amountColX - 18) || numCells[numCells.length - 1];

        const qty = numsBeforePrice.length > 0 ? numsBeforePrice[numsBeforePrice.length - 1].val : null;
        const unitPriceList = priceCell ? parseItNumber(priceCell.text) : null;
        const discountPct = scCell ? parseItNumber(scCell.text) : null;
        const totalPrice = amountCell ? parseItNumber(amountCell.text) : null;

        let unitPrice = null;
        if (totalPrice !== null && qty !== null && qty > 0) {
          unitPrice = Math.round((totalPrice / qty) * 10000) / 10000;
        } else if (unitPriceList !== null) {
          unitPrice =
            discountPct !== null
              ? Math.round(unitPriceList * (1 - discountPct / 100) * 10000) / 10000
              : unitPriceList;
        }

        const descParts = [...extraPrefixDesc, leftText].filter(Boolean);
        currentItem = {
          row_index: items.length,
          ddt_ref: activeDdtRef,
          ddt_short: activeDdtShort,
          ddt_date: activeDdtDate,
          of_ref: '',
          supplier_item_code: supplierItemCode,
          description: descParts.join(' ').trim(),
          uom,
          qty,
          unit_price_list: unitPriceList,
          discount_pct: discountPct,
          unit_price: unitPrice,
          total_price: totalPrice,
          raw_commessa_lines: []
        };
        continue;
      }

      // Testo non numerico dentro la tabella
      const leftOnly = row.cells
        .filter(c => c.x < umColX - 10)
        .map(c => c.text)
        .join(' ')
        .trim();
      if (!leftOnly) continue;

      if (currentItem) {
        const ofMatch = leftOnly.match(/\b(?:RIF\.?\s*ORDINE|ODA|ORDINE|VS\.?\s*ORD\.?)\s*(?:N\.?|NR\.?)?\s*([A-Z0-9\/-]+)/i);
        if (ofMatch) {
          currentItem.of_ref = ofMatch[1].trim();
          continue;
        }
        if (/^Lotto\s*:/i.test(leftOnly) || /^Quantit[aà]\s+/i.test(leftOnly)) {
          continue;
        }
        // Se compare il codice articolo fornitore della riga successiva (es. TRAROVT90/SX10/470SPVE490F100PZ64KA)
        if (/^[A-Z0-9\/._-]{10,}$/i.test(leftOnly) && !/\s/.test(leftOnly) && /\d/.test(leftOnly)) {
          finalizeCurrentItem();
          pendingPreLines.push(leftOnly);
          continue;
        }
        // Rileva se la riga contiene il codice commessa (es. "CORO MARIA 8301") o è continuazione descrizione (es. "VERNICIATO")
        const hasCommessaHint = Boolean(currentItem.of_ref) || /\b[A-Z0-9]{4}\b/.test(leftOnly);
        if (!currentItem.of_ref && /^[A-ZÀ-Ù0-9\s\/[\].,-]{2,40}$/.test(leftOnly) && !/\d{4}/.test(leftOnly) && !/\b[A-Z0-9]*\d[A-Z0-9]*\b/.test(leftOnly)) {
          currentItem.description = `${currentItem.description} ${leftOnly}`.trim();
        } else if (hasCommessaHint) {
          currentItem.raw_commessa_lines.push(leftOnly);
        } else {
          currentItem.description = `${currentItem.description} ${leftOnly}`.trim();
        }
      } else {
        pendingPreLines.push(leftOnly);
      }
    }

    finalizeCurrentItem();
  }

  // Propaga eventuale RIF ORDINE / commessa di fine blocco DDT alle righe precedenti dello stesso DDT
  const byDdt = new Map();
  for (const it of items) {
    if (!it.ddt_ref) continue;
    if (!byDdt.has(it.ddt_ref)) byDdt.set(it.ddt_ref, []);
    byDdt.get(it.ddt_ref).push(it);
  }
  for (const group of byDdt.values()) {
    if (group.length < 2) continue;
    const sharedOf = group.find(g => g.of_ref)?.of_ref || '';
    const sharedCommLines = group.find(g => g.raw_commessa_lines?.length > 0)?.raw_commessa_lines || [];
    for (const g of group) {
      let changed = false;
      if (!g.of_ref && sharedOf) {
        g.of_ref = sharedOf;
        changed = true;
      }
      if ((!g.raw_commessa_lines || g.raw_commessa_lines.length === 0) && sharedCommLines.length > 0) {
        g.raw_commessa_lines = [...sharedCommLines];
        changed = true;
      }
      if (changed) {
        g.reference_text = [
          g.raw_commessa_lines.join(' '),
          g.ddt_ref,
          g.of_ref,
          g.description,
          g.supplier_item_code
        ]
          .filter(Boolean)
          .join(' ');
      }
    }
  }

  return {
    file_name: fileName,
    invoice_number: invoiceNumber,
    invoice_date: invoiceDate,
    supplier_name: supplierName,
    items
  };
}

export function isLikelyCourtesyInvoicePdf(parsedInvoice, fileName = '') {
  if (!parsedInvoice || !Array.isArray(parsedInvoice.items) || parsedInvoice.items.length === 0) {
    return false;
  }
  const hasHeaderMeta = Boolean(
    parsedInvoice.invoice_number ||
      parsedInvoice.supplier_name ||
      /fattur|vendita|cortesia|riepilogativa/i.test(String(fileName || ''))
  );
  if (!hasHeaderMeta) return false;
  return parsedInvoice.items.some(
    it =>
      (Boolean(it.uom) || Boolean(it.ddt_ref) || Boolean(it.of_ref)) &&
      it.qty !== null &&
      (it.total_price !== null || it.unit_price !== null)
  );
}

function normalizeWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3);
}

export function matchInvoiceToWarehouseArticles(parsedInvoice, commesse, giobbyDocs, existingValuations = {}) {
  // Estrae gli articoli presenti oggi più quelli presenti alla data fattura (se storica)
  const currentItems = extractWarehouseArticles(commesse, giobbyDocs, {
    warehouseValuations: existingValuations
  });
  const byKey = new Map(currentItems.map(i => [i.valuation_key, i]));
  if (parsedInvoice?.invoice_date) {
    const atDateItems = extractWarehouseArticles(commesse, giobbyDocs, {
      asOfDate: parsedInvoice.invoice_date,
      warehouseValuations: existingValuations
    });
    for (const it of atDateItems) {
      if (!byKey.has(it.valuation_key)) byKey.set(it.valuation_key, it);
    }
  }
  const warehouseItems = Array.from(byKey.values());
  const invSupplierWords = new Set(normalizeWords(parsedInvoice?.supplier_name).filter(w => !['srl', 'snc', 'spa', 'sas', 'trading'].includes(w)));

  const matchedRows = (parsedInvoice?.items || []).map(invItem => {
    const refText = `${invItem.reference_text || ''} ${invItem.raw_commessa_lines?.join(' ') || ''}`;
    const refUpper = refText.toUpperCase();
    const invDescWords = new Set(normalizeWords(invItem.description));

    let best = null;
    for (const wh of warehouseItems) {
      let score = 0;
      const reasons = [];

      // 1. Codice alfanumerico commessa (+55 pt)
      const qCode = String(wh.quote_code || '').trim().toUpperCase();
      if (qCode && new RegExp(`(^|[^A-Z0-9])${qCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Z0-9]|$)`, 'i').test(refUpper)) {
        score += 55;
        reasons.push(`Codice commessa ${qCode}`);
      }

      // 2. Numero EM / DDT fornitore (+40 pt)
      const whEmDigits = String(wh.em_number || '').replace(/\D+/g, '');
      const invDdtDigits = String(invItem.ddt_ref || '').replace(/\D+/g, '');
      if (whEmDigits && invDdtDigits && (invDdtDigits === whEmDigits || invDdtDigits.endsWith(whEmDigits) || invItem.ddt_short === whEmDigits)) {
        score += 40;
        reasons.push(`EM ${wh.em_number}`);
      }

      // 3. Numero OF (+30 pt)
      if (invItem.of_ref && wh.of_refs) {
        const ofTokens = String(wh.of_refs).split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
        if (ofTokens.includes(String(invItem.of_ref).trim())) {
          score += 30;
          reasons.push(`OF ${invItem.of_ref}`);
        }
      }

      // 4. Nome cliente (+25 pt)
      const clientWords = normalizeWords(wh.client_name);
      if (clientWords.length > 0 && clientWords.every(w => refText.toLowerCase().includes(w))) {
        score += 25;
        reasons.push(`Cliente ${wh.client_name}`);
      }

      // 5. Quantità (+30 pt)
      if (invItem.qty !== null && wh.qty !== null && Math.abs(Number(invItem.qty) - Number(wh.qty)) < 0.05) {
        score += 30;
        reasons.push(`Q.tà ${wh.qty} ${wh.uom || ''}`.trim());
      }

      // 6. Descrizione prodotto (+15 pt)
      const KEY_3_LETTER = new Set(['wpc', 'spc', 'mdf', 'lvt', 'ral', 'pvc', 'top', 'led']);
      const whDescWords = normalizeWords(wh.description).filter(w => w.length >= 4 || KEY_3_LETTER.has(w));
      const sharedDesc = whDescWords.filter(w => {
        if (invDescWords.has(w)) return true;
        if (w.length >= 5) {
          for (const iw of invDescWords) {
            if (iw.length >= 5 && (w.startsWith(iw.slice(0, 4)) || iw.startsWith(w.slice(0, 4)))) return true;
          }
        }
        return false;
      });
      if (sharedDesc.length >= 2 || (sharedDesc.length >= 1 && (sharedDesc.includes('wpc') || sharedDesc.includes('spc') || sharedDesc.includes('clip')))) {
        score += 15;
        reasons.push('Descrizione prodotto');
      }

      // Verifica compatibilità fornitore (+20 pt se compatibile, -25 pt se palesemente diverso)
      if (invSupplierWords.size > 0 && wh.supplier) {
        const whSupWords = normalizeWords(wh.supplier);
        const sharesSup = whSupWords.some(w => invSupplierWords.has(w));
        if (sharesSup) {
          score += 20;
          reasons.push(`Fornitore ${wh.supplier}`);
        } else {
          score -= 25;
        }
      }

      if (!best || score > best.score) {
        best = { item: wh, score, reasons };
      }
    }

    const isMatched = Boolean(best && best.score >= 45);
    const matchedItem = isMatched ? best.item : null;

    return {
      ...invItem,
      matched: isMatched,
      confidence: best ? Math.max(0, Math.min(100, best.score)) : 0,
      match_reasons: isMatched ? best.reasons : [],
      matched_item: matchedItem
        ? {
            valuation_key: matchedItem.valuation_key,
            commessa_id: matchedItem.commessa_id,
            quote_code: matchedItem.quote_code,
            client_name: matchedItem.client_name,
            em_doc_id: matchedItem.em_doc_id,
            em_number: matchedItem.em_number,
            description: matchedItem.description,
            qty: matchedItem.qty,
            uom: matchedItem.uom,
            supplier: matchedItem.supplier
          }
        : null,
      valuation_key: matchedItem ? matchedItem.valuation_key : null
    };
  });

  return {
    ...parsedInvoice,
    items: matchedRows,
    available_warehouse_items: warehouseItems.map(w => ({
      valuation_key: w.valuation_key,
      commessa_id: w.commessa_id,
      quote_code: w.quote_code,
      client_name: w.client_name,
      em_doc_id: w.em_doc_id,
      em_number: w.em_number,
      description: w.description,
      qty: w.qty,
      uom: w.uom,
      supplier: w.supplier
    }))
  };
}
