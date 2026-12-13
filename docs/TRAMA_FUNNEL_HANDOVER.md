# Handover Tecnico — Funnel Marketing `Trama ↔ Genesy ↔ Nexus`

**Obiettivo:** collegare in **sola lettura** i contatti marketing ricevuti su **Trama** con i preventivi su **Genesy** (`quotes.trama_marketing_contact_id`) per mostrare su **Nexus**:
`Contatti ricevuti → Senza preventivo → Aperti → Chiusi → Persi` (sia numero sia euro, per venditore, zona, popolazione e canale marketing).

> **Stato attuale:** nessuna modifica è stata fatta né in **Trama** né in **Genesy**.

---

## 1. Cosa è già verificato e funzionante oggi (sola lettura)
- **Endpoint Trama attuale** (via proxy Genesy):
  `GET https://genesy.netlify.app/.netlify/functions/trama-proxy?action=marketing-contacts`
  *(o diretto `GET {TRAMA_API_BASE_URL}/api/integrations/genesy/marketing-contacts` con Bearer `GENESY_INTEGRATION_API_KEY`)*
- **Risposta attuale:** array JSON (`355` contatti verificati il 13/12/2026) con campi:
  ```json
  {
    "id": 145,
    "nome": "Tania Iacobucci",
    "citta": "Bologna",
    "provincia": "BO",
    "cellulare": "3349017389",
    "email": null
  }
  ```
- **Lato Genesy (Supabase `quotes`):**
  I preventivi `MARKETING` collegati a Trama hanno già il campo `trama_marketing_contact_id` valorizzato (es. `145`, `167`, `178`, `141`, `131`, `134`, `11`, `40`, `75`).

---

## 2. Piccola estensione richiesta a **Trama** (retrocompatibile, sola lettura)
Per abilitare il funnel completo su Nexus, basta aggiungere **3 campi opzionali** agli oggetti restituiti da `GET /api/integrations/genesy/marketing-contacts` (senza toccare nessuno dei campi esistenti):

```json
{
  "id": 145,
  "nome": "Tania Iacobucci",
  "citta": "Bologna",
  "provincia": "BO",
  "cellulare": "3349017389",
  "email": null,
  "agente": "Mondello Filippo",
  "provenienza": "Google Ads",
  "created_at": "2026-11-18T10:25:00Z"
}
```

*(I nomi esatti dei campi vanno bene anche come `venditore`/`agent`, `canale`/`source`, `data_ricezione`/`data`: il connettore su Nexus accetterà gli alias.)*

### Campi opzionali aggiuntivi (se già presenti su Trama)
- `campagna` (nome campagna Ads/Meta)
- `stato_lead` (es. nuovo, contattato, archiviato)

---

## 3. Prompt pronto da incollare in una nuova chat (quando Trama è pronto)

> Copia e incolla questo blocco insieme al gestore di Trama quando i 3 campi sopra saranno esposti:

```text
Completiamo l'integrazione in sola lettura Funnel Marketing (Trama -> Genesy -> Nexus) descritta in:
C:\Users\Magazzino\Il mio Drive\drive\Antigravity\AI\docs\TRAMA_FUNNEL_HANDOVER.md

Requisiti:
1. NON modificare nulla né in Trama né in Genesy.
2. Verifica in sola lettura i campi effettivamente restituiti da GET /api/integrations/genesy/marketing-contacts (via TRAMA_API_BASE_URL + GENESY_INTEGRATION_API_KEY in AI/.env.local oppure tramite proxy Genesy https://genesy.netlify.app/.netlify/functions/trama-proxy?action=marketing-contacts).
3. Crea su Nexus il connettore AI/lib/connectors/trama-marketing.js (con cache 5 min) e il modulo AI/lib/funnel-marketing.js che incrocia i contatti Trama con quotes.trama_marketing_contact_id di Genesy.
4. Esponi GET /api/genesy/stats/funnel-marketing e integra una scheda "📣 Funnel Marketing (Trama)" in Statistiche Genesy con colonne: Venditore, Canale/Provenienza, Contatti ricevuti, Con preventivo, Senza preventivo, Chiusi (n/€), Aperti (n/€), Persi (n/€), % Preventivazione, % Chiusura su Lead, % Chiusura su Preventivi, più eventuali anomalie di associazione (nome cliente Genesy ≠ nome contatto Trama).
5. Collega anche il tool get_funnel_marketing in AI/lib/ai-engine.js.
```
