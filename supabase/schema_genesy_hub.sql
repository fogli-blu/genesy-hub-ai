-- Schema Supabase per Genesy Hub (distribuzione multi-agente Cloud)
-- Eseguire su Supabase SQL Editor quando si migra da file JSON locali al Cloud 24/7

CREATE TABLE IF NOT EXISTS public.gh_listini_posa (
  id text PRIMARY KEY,
  tipo text NOT NULL CHECK (tipo IN ('interno', 'artigiano')),
  nome text NOT NULL,
  tariffa_oraria numeric NOT NULL DEFAULT 28,
  tariffe_mq jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.gh_rapportini_posa (
  id text PRIMARY KEY,
  cantiere_id text,
  cantiere_nome text NOT NULL,
  quote_code text DEFAULT '',
  data date NOT NULL,
  tipo_esecutore text NOT NULL CHECK (tipo_esecutore IN ('interno', 'artigiano')),
  esecutore_id text,
  esecutore_nome text NOT NULL,
  tipo_lavorazione text NOT NULL DEFAULT 'ORE',
  ore_lavorate numeric NOT NULL DEFAULT 0,
  mq_posati numeric NOT NULL DEFAULT 0,
  costo_calcolato numeric NOT NULL DEFAULT 0,
  criterio_calcolo text DEFAULT '',
  note text DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.gh_scadenze_sicurezza (
  id text PRIMARY KEY,
  tipo text NOT NULL CHECK (tipo IN ('DURC', 'POS', 'Subappalto', 'Assicurazione', 'Altro')),
  soggetto text NOT NULL,
  cantiere_nome text DEFAULT '',
  data_scadenza date NOT NULL,
  note text DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.gh_listini_posa ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gh_rapportini_posa ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gh_scadenze_sicurezza ENABLE ROW LEVEL SECURITY;

CREATE POLICY "gh_auth_read_listini" ON public.gh_listini_posa FOR SELECT TO authenticated USING (true);
CREATE POLICY "gh_auth_rw_rapportini" ON public.gh_rapportini_posa FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY "gh_auth_rw_scadenze" ON public.gh_scadenze_sicurezza FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- Chat interna a Ticket (Magazzino / Amministrazione / Commerciali)
CREATE TABLE IF NOT EXISTS public.gh_tickets (
  id text PRIMARY KEY,
  oggetto text NOT NULL,
  reparto_mittente text NOT NULL,
  reparto_destinatario text NOT NULL,
  commessa_codice text DEFAULT '',
  cantiere_nome text DEFAULT '',
  priorita text NOT NULL DEFAULT 'Normale' CHECK (priorita IN ('Bassa', 'Normale', 'Alta', 'Urgente')),
  stato text NOT NULL DEFAULT 'Aperto' CHECK (stato IN ('Aperto', 'In Lavorazione', 'In Attesa', 'Risolto', 'Chiuso')),
  created_by text NOT NULL,
  assigned_to text DEFAULT '',
  esito text DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.gh_ticket_messaggi (
  id text PRIMARY KEY,
  ticket_id text NOT NULL REFERENCES public.gh_tickets(id) ON DELETE CASCADE,
  autore text NOT NULL,
  reparto text DEFAULT '',
  tipo text NOT NULL DEFAULT 'messaggio' CHECK (tipo IN ('messaggio', 'sistema')),
  testo text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.gh_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gh_ticket_messaggi ENABLE ROW LEVEL SECURITY;

CREATE POLICY "gh_auth_rw_tickets" ON public.gh_tickets FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY "gh_auth_rw_ticket_messaggi" ON public.gh_ticket_messaggi FOR ALL TO authenticated USING (true) WITH CHECK (true);
