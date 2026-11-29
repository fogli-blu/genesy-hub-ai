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
