# Guida Deploy Cloud 24/7 (Opzione 1 — Render + Supabase + AI Pay-as-you-go)

Questa guida porta **Hub AI — Commesse, Cantieri & Giobby** online 24/7 per te e tutti gli agenti (anche a PC spento).

---

## Passo 1 — Crea le tabelle condivise su Supabase
1. Apri il tuo progetto Supabase (`joqzlsmrznitrgooirgo.supabase.co`) → **SQL Editor**.
2. Incolla ed esegui il contenuto di `supabase/schema_genesy_hub.sql`.
   - Questo abilita il salvataggio condiviso multi-agente di **Rapportini**, **Listini Posa** e **Scadenze DURC/POS**.

## Passo 2 — Aggiorna lo Snapshot dei dati locali (prima del deploy)
Esegui nella cartella `AI`:
```powershell
node scripts/build_cloud_snapshot.js
```
Genera `data/cloud_snapshot.json` con commesse, cantieri, Giobby e listini d'acquisto così il server Cloud parte subito con tutto lo storico.

## Passo 3 — Carica su GitHub e collega a Render
1. Crea un repository privato su GitHub e fai push della cartella `AI/` (`.gitignore` esclude automaticamente `.env.local`).
2. Su [Render](https://render.com) → **New +** → **Blueprint** (oppure **Web Service**) e seleziona il repository (`render.yaml` è già configurato).
3. Imposta le **Environment Variables** su Render copiando i valori da `AI/.env.local` e `Nuovo Cruscotto/.env.local`:
   - `HOST=0.0.0.0`
   - `AI_FULL_CONTEXT=true`
   - `GROQ_API_KEY` (o `GEMINI_API_KEY`) — consigliato piano Pay-as-you-go per zero limiti 429
   - `CRUSCOTTO_PIN_ADMIN`, `CRUSCOTTO_AGENT_PINS`, `SESSION_SECRET`
   - `GIOBBY_CLIENT_ID`, `GIOBBY_USER`, `GIOBBY_PASSWORD`, `GIOBBY_CID` (e `GIOBBY_BO_*`)
   - `GENESY_SUPABASE_URL`, `GENESY_SUPABASE_ANON_KEY`, `GENESY_EMAIL`, `GENESY_PASSWORD`

## Passo 4 — Distribuisci agli Agenti
Render ti darà un URL HTTPS (es. `https://hub-ai-commesse.onrender.com`).
Ogni agente lo apre dal browser dello smartphone o PC ed entra con il proprio **PIN Agente** (vedendo solo le proprie commesse, cantieri, statistiche e rapportini).
