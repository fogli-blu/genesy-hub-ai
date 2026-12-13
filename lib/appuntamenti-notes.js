import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';

const NOTES_FILE = path.join(APP_ROOT, 'data', 'appuntamenti_note.json');

function normKey(v) {
  return String(v ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
}

export function loadAppointmentNotes() {
  try {
    if (!fs.existsSync(NOTES_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveAppointmentNotes(list) {
  const dir = path.dirname(NOTES_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(NOTES_FILE, JSON.stringify(list, null, 2), 'utf8');
}

export function getAppointmentNotesMap() {
  const list = loadAppointmentNotes();
  const map = new Map();
  for (const n of list) {
    const keys = [normKey(n.quote_key), normKey(n.quote_id)].filter(Boolean);
    for (const k of keys) {
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(n);
    }
  }
  for (const arr of map.values()) {
    arr.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  }
  return map;
}

export function deleteAppointmentNote(id) {
  const list = loadAppointmentNotes();
  const next = list.filter(n => String(n.id) !== String(id));
  if (next.length === list.length) return { ok: false, error: 'Nota appuntamento non trovata.' };
  saveAppointmentNotes(next);
  return { ok: true, total: next.length };
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch {}
    }
    return null;
  }
}

function normalizeArray(v) {
  if (!Array.isArray(v)) return [];
  return v.map(x => String(x || '').trim()).filter(Boolean).slice(0, 8);
}

async function callGeminiAnalyze({ cliente, quoteKey, text, audioBase64, audioMime }, config) {
  const apiKey = String(config?.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      error: 'GEMINI_API_KEY non configurata: salvato il testo grezzo senza analisi AI.'
    };
  }

  const models = [
    config?.GEMINI_MODEL || process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-1.5-flash'
  ].filter((m, i, arr) => m && arr.indexOf(m) === i);

  const isLongText = Boolean(text && text.length > 2500 && !audioBase64);
  const transcriptFieldHint = isLongText
    ? 'sintesi fedele e strutturata dei momenti chiave dell\'appuntamento (max 15-20 righe, NON ricopiare l\'intera trascrizione parola per parola)'
    : 'trascrizione pulita o sintesi fedele dell\'appuntamento';

  const instruction = `Sei un assistente commerciale esperto per Parquet Romagna (parquet, decking, WPC, SPC, posa).
Analizza questo appuntamento/trascrizione per il cliente "${cliente || 'N/D'}" (preventivo ${quoteKey || 'N/D'}).
Rispondi ESCLUSIVAMENTE con un oggetto JSON valido in italiano con queste chiavi esatte:
{
  "transcript": "${transcriptFieldHint}",
  "punti_forza": ["cosa è piaciuto / segnali positivi / urgenza del cliente"],
  "blocchi": ["obiezioni, dubbi sul prezzo, tempi, concorrente o ostacoli emersi"],
  "concorrente_citato": "nome del concorrente citato oppure stringa vuota",
  "prossimi_passi": ["azione concreta con eventuale scadenza"],
  "consigli_chiusura": ["consiglio operativo mirato per chiudere questo preventivo"],
  "whatsapp_suggerito": "messaggio WhatsApp breve e cordiale pronto da inviare basato su quanto emerso"
}`;

  const parts = [{ text: instruction }];
  if (audioBase64 && audioMime) {
    parts.push({
      inline_data: {
        mime_type: audioMime,
        data: audioBase64
      }
    });
  }
  if (text) {
    parts.push({ text: `Testo / appunti / trascrizione:\n${text}` });
  }

  let lastErr = '';
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json'
          }
        }),
        signal: AbortSignal.timeout(isLongText ? 90000 : 45000)
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status} (${model})`;
        continue;
      }
      const data = await res.json();
      const outText = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      const parsed = extractJsonObject(outText);
      if (parsed) {
        return {
          ok: true,
          model,
          transcript: String(parsed.transcript || text || '').trim(),
          punti_forza: normalizeArray(parsed.punti_forza),
          blocchi: normalizeArray(parsed.blocchi),
          concorrente_citato: String(parsed.concorrente_citato || '').trim(),
          prossimi_passi: normalizeArray(parsed.prossimi_passi),
          consigli_chiusura: normalizeArray(parsed.consigli_chiusura),
          whatsapp_suggerito: String(parsed.whatsapp_suggerito || '').trim()
        };
      }
      lastErr = `Risposta non JSON (${model})`;
    } catch (err) {
      lastErr = err.message || String(err);
    }
  }
  return { ok: false, error: lastErr || 'Analisi Gemini non riuscita.' };
}

export async function analyzeAndSaveAppointmentNote(payload = {}, user = {}, config = {}) {
  const quoteKey = normKey(payload.quote_key || payload.quote_code || payload.quote_id || '');
  const quoteId = String(payload.quote_id || '').trim();
  const cliente = String(payload.cliente || '').trim();
  const text = String(payload.text || '').trim();
  const audioBase64 = String(payload.audio_base64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  const audioMime = String(payload.audio_mime || '').trim() || 'audio/webm';
  const sourceFilename = String(payload.source_filename || '').trim();

  if (!quoteKey && !quoteId) {
    return { ok: false, error: 'Riferimento preventivo mancante.' };
  }
  if (!text && !audioBase64) {
    return { ok: false, error: 'Inserisci un testo o carica/registra un audio.' };
  }
  // Limite di sicurezza ~18 MB base64 (~13.5 MB audio)
  if (audioBase64 && audioBase64.length > 18 * 1024 * 1024) {
    return { ok: false, error: 'File audio troppo grande (max ~13 MB). Carica la trascrizione o un estratto.' };
  }

  const ai = await callGeminiAnalyze(
    { cliente, quoteKey: quoteKey || quoteId, text, audioBase64, audioMime },
    config
  );

  // Nota privacy/GDPR: l'audio NON viene salvato su disco — viene scartato subito dopo l'analisi.
  const entry = {
    id: `appnote-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    quote_key: quoteKey || quoteId,
    quote_id: quoteId,
    cliente,
    source_type: audioBase64 ? 'audio' : 'text',
    source_filename: sourceFilename,
    created_by: String(user?.user || 'utente'),
    created_at: new Date().toISOString(),
    ai_ok: ai.ok,
    ai_model: ai.ok ? ai.model : '',
    ai_error: ai.ok ? '' : (ai.error || ''),
    transcript: ai.ok ? ai.transcript : text,
    punti_forza: ai.ok ? ai.punti_forza : [],
    blocchi: ai.ok ? ai.blocchi : [],
    concorrente_citato: ai.ok ? ai.concorrente_citato : '',
    prossimi_passi: ai.ok ? ai.prossimi_passi : [],
    consigli_chiusura: ai.ok ? ai.consigli_chiusura : [],
    whatsapp_suggerito: ai.ok ? ai.whatsapp_suggerito : ''
  };

  const list = loadAppointmentNotes();
  list.unshift(entry);
  saveAppointmentNotes(list);

  return { ok: true, note: entry };
}
