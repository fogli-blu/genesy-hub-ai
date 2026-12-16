-- ============================================================================
-- MIGRAZIONE COMPLETA HUB AI -> GENESYS PR (joqzlsmrznitrgooirgo)
-- Generato da backup: db_cluster-16-12-2026@08-25-30.backup.gz
-- Sicuro da eseguire piu' volte (idempotente)
-- ============================================================================

-- 1. SCHEMA GENESY HUB (listini posa, rapportini, scadenze, tickets)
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

DROP POLICY IF EXISTS "gh_auth_read_listini" ON public.gh_listini_posa;
CREATE POLICY "gh_auth_read_listini" ON public.gh_listini_posa FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "gh_auth_rw_rapportini" ON public.gh_rapportini_posa;
CREATE POLICY "gh_auth_rw_rapportini" ON public.gh_rapportini_posa FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "gh_auth_rw_scadenze" ON public.gh_scadenze_sicurezza;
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

DROP POLICY IF EXISTS "gh_auth_rw_tickets" ON public.gh_tickets;
CREATE POLICY "gh_auth_rw_tickets" ON public.gh_tickets FOR ALL TO authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "gh_auth_rw_ticket_messaggi" ON public.gh_ticket_messaggi;
CREATE POLICY "gh_auth_rw_ticket_messaggi" ON public.gh_ticket_messaggi FOR ALL TO authenticated USING (true) WITH CHECK (true);


-- 2. SCHEMA HUB STATE (gh_storico_ai, gh_hub_state, private.gh_secrets)
-- Schema Supabase per persistenza multi-PC e Cloud di Storico AI e Genesy Hub Store
-- Eseguire nel SQL Editor del progetto Supabase Hub AI (HUB_SUPABASE_URL).
-- Prima di eseguire, sostituisci 'de64de0fd0355f5a89ed79072a47dd0f56cce78ab5bb9479972b2e9b088c5805' con il valore della tua variabile HUB_ASSOC_SECRET.

CREATE SCHEMA IF NOT EXISTS private;

CREATE TABLE IF NOT EXISTS private.gh_secrets (
  key text PRIMARY KEY,
  value text NOT NULL
);

ALTER TABLE private.gh_secrets ENABLE ROW LEVEL SECURITY;

-- Inserisci/aggiorna il segreto condiviso (sostituisci il valore prima di eseguire)
INSERT INTO private.gh_secrets (key, value)
VALUES ('hub_assoc_secret', 'de64de0fd0355f5a89ed79072a47dd0f56cce78ab5bb9479972b2e9b088c5805')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;

CREATE OR REPLACE FUNCTION private.check_hub_secret(p_secret text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = private, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM private.gh_secrets
    WHERE key = 'hub_assoc_secret' AND value = COALESCE(p_secret, '')
  );
$$;

-- 1. Tabella Storico AI (una riga per commessa archiviata: merge sicuro tra più PC)
CREATE TABLE IF NOT EXISTS public.gh_storico_ai (
  commessa_key text PRIMARY KEY,
  quote_code text DEFAULT '',
  cliente text DEFAULT '',
  agente text DEFAULT '',
  data text DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archived_by text DEFAULT 'system'
);

ALTER TABLE public.gh_storico_ai ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.rpc_list_storico_ai(p_hub_secret text)
RETURNS SETOF public.gh_storico_ai
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF NOT private.check_hub_secret(p_hub_secret) THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;
  RETURN QUERY SELECT * FROM public.gh_storico_ai ORDER BY archived_at DESC;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_upsert_storico_ai(p_hub_secret text, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_item jsonb;
  v_count integer := 0;
BEGIN
  IF NOT private.check_hub_secret(p_hub_secret) THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;
  IF jsonb_typeof(p_items) <> 'array' THEN
    RETURN 0;
  END IF;
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.gh_storico_ai (
      commessa_key, quote_code, cliente, agente, data, payload, archived_at, archived_by
    ) VALUES (
      lower(trim(COALESCE(v_item->>'commessa_key', v_item->>'quote_code', ''))),
      COALESCE(v_item->>'quote_code', ''),
      COALESCE(v_item->>'cliente', ''),
      COALESCE(v_item->>'agente', ''),
      COALESCE(v_item->>'data', ''),
      v_item,
      COALESCE((v_item->>'archived_at')::timestamptz, now()),
      COALESCE(v_item->>'archived_by', 'system')
    )
    ON CONFLICT (commessa_key) DO UPDATE SET
      quote_code = EXCLUDED.quote_code,
      cliente = EXCLUDED.cliente,
      agente = EXCLUDED.agente,
      data = EXCLUDED.data,
      payload = EXCLUDED.payload,
      archived_at = EXCLUDED.archived_at,
      archived_by = EXCLUDED.archived_by;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_delete_storico_ai(p_hub_secret text, p_commessa_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_key text := lower(trim(COALESCE(p_commessa_key, '')));
BEGIN
  IF NOT private.check_hub_secret(p_hub_secret) THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;
  DELETE FROM public.gh_storico_ai
  WHERE commessa_key = v_key OR lower(trim(quote_code)) = v_key;
  RETURN FOUND;
END;
$$;

-- 2. Tabella generica per tutte le sezioni di genesy_hub_store.json
CREATE TABLE IF NOT EXISTS public.gh_hub_state (
  section_key text PRIMARY KEY,
  payload jsonb NOT NULL DEFAULT 'null'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text DEFAULT 'system'
);

ALTER TABLE public.gh_hub_state ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.rpc_list_hub_state(p_hub_secret text)
RETURNS SETOF public.gh_hub_state
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF NOT private.check_hub_secret(p_hub_secret) THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;
  RETURN QUERY SELECT * FROM public.gh_hub_state;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_save_hub_state(
  p_hub_secret text,
  p_section_key text,
  p_payload jsonb,
  p_updated_by text DEFAULT 'system'
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF NOT private.check_hub_secret(p_hub_secret) THEN
    RAISE EXCEPTION 'UNAUTHORIZED';
  END IF;
  INSERT INTO public.gh_hub_state (section_key, payload, updated_at, updated_by)
  VALUES (p_section_key, COALESCE(p_payload, 'null'::jsonb), now(), COALESCE(p_updated_by, 'system'))
  ON CONFLICT (section_key) DO UPDATE SET
    payload = EXCLUDED.payload,
    updated_at = now(),
    updated_by = EXCLUDED.updated_by;
  RETURN true;
END;
$$;

GRANT EXECUTE ON FUNCTION public.rpc_list_storico_ai(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_upsert_storico_ai(text, jsonb) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_delete_storico_ai(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_list_hub_state(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_save_hub_state(text, text, jsonb, text) TO anon, authenticated;


-- 3. SCHEMA HUB DOC ASSOCIATIONS (da create_hub_doc_associations_atomic)
create schema if not exists private;

create table if not exists private.hub_config (
  k text primary key,
  v text not null
);

insert into private.hub_config (k, v)
values ('hub_assoc_secret', 'de64de0fd0355f5a89ed79072a47dd0f56cce78ab5bb9479972b2e9b088c5805')
on conflict (k) do update set v = excluded.v;

create table if not exists public.hub_doc_associations (
  id text primary key,
  cantiere_id text not null,
  doc_id text not null default '',
  giobby_id text not null default '',
  doc_type text not null default '',
  doc_number text not null default '',
  doc_date text not null default '',
  partner text not null default '',
  reference text not null default '',
  sede_code text not null default 'romagna',
  taxable_amount numeric(14,2),
  total_amount numeric(14,2) not null default 0,
  attributed_amount numeric(14,2) not null default 0,
  status text not null check (status in ('active','rejected','revoked')),
  source text not null default 'manual_hub',
  reason text not null,
  author text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_by text,
  revoked_at timestamptz,
  revoke_reason text
);

create index if not exists idx_hub_doc_assoc_cantiere on public.hub_doc_associations (cantiere_id);
create index if not exists idx_hub_doc_assoc_doc on public.hub_doc_associations (doc_id, giobby_id) where status = 'active';

create table if not exists public.hub_doc_associations_audit (
  audit_id bigserial primary key,
  assoc_id text not null references public.hub_doc_associations(id) on delete cascade,
  action text not null,
  actor text not null,
  reason text not null,
  attributed_amount numeric(14,2) not null default 0,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.hub_doc_associations enable row level security;
alter table public.hub_doc_associations_audit enable row level security;

revoke all on public.hub_doc_associations, public.hub_doc_associations_audit from anon, authenticated;

create or replace function private.assert_hub_secret(p_secret text)
returns void
language plpgsql
security definer
set search_path = private, public
as $$
declare
  expected text;
begin
  select v into expected from private.hub_config where k = 'hub_assoc_secret';
  if expected is null or p_secret is null or p_secret <> expected then
    raise exception 'UNAUTHORIZED_HUB_SECRET';
  end if;
end;
$$;

create or replace function public.rpc_list_hub_doc_associations(p_hub_secret text)
returns setof public.hub_doc_associations
language plpgsql
security definer
set search_path = public, private
as $$
begin
  perform private.assert_hub_secret(p_hub_secret);
  return query select * from public.hub_doc_associations order by updated_at desc;
end;
$$;

create or replace function public.rpc_save_hub_doc_association(
  p_hub_secret text,
  p_id text,
  p_cantiere_id text,
  p_doc_id text,
  p_giobby_id text,
  p_doc_type text,
  p_doc_number text,
  p_doc_date text,
  p_partner text,
  p_reference text,
  p_sede_code text,
  p_taxable_amount numeric,
  p_total_amount numeric,
  p_attributed_amount numeric,
  p_status text,
  p_source text,
  p_reason text,
  p_author text,
  p_external_attributed numeric default 0
)
returns public.hub_doc_associations
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_lock_key text;
  v_existing_id text;
  v_other_sum numeric(14,2) := 0;
  v_total_after numeric(14,2) := 0;
  v_now timestamptz := now();
  v_action text;
  v_row public.hub_doc_associations;
begin
  perform private.assert_hub_secret(p_hub_secret);

  if coalesce(trim(p_cantiere_id), '') = '' or (coalesce(trim(p_doc_id), '') = '' and coalesce(trim(p_giobby_id), '') = '') then
    raise exception 'INVALID_PARAMS: cantiere_id and doc_id/giobby_id required';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'INVALID_PARAMS: reason required';
  end if;

  v_lock_key := coalesce(nullif(trim(p_doc_id), ''), trim(p_giobby_id));
  perform pg_advisory_xact_lock(hashtext(v_lock_key));

  if p_status = 'active' and coalesce(p_total_amount, 0) > 0 then
    select coalesce(sum(attributed_amount), 0)
      into v_other_sum
      from public.hub_doc_associations
     where status = 'active'
       and cantiere_id <> p_cantiere_id
       and (
         (coalesce(p_doc_id, '') <> '' and doc_id = p_doc_id)
         or (coalesce(p_giobby_id, '') <> '' and giobby_id = p_giobby_id)
       );

    v_total_after := round(v_other_sum + coalesce(p_external_attributed, 0) + coalesce(p_attributed_amount, 0), 2);
    if v_total_after > round(p_total_amount, 2) + 0.01 then
      raise exception 'OVER_ATTRIBUTION: somma (%) superiore all''importo originale (%)', v_total_after, p_total_amount;
    end if;
  end if;

  select id into v_existing_id
    from public.hub_doc_associations
   where cantiere_id = p_cantiere_id
     and status <> 'revoked'
     and (
       (coalesce(p_doc_id, '') <> '' and doc_id = p_doc_id)
       or (coalesce(p_giobby_id, '') <> '' and giobby_id = p_giobby_id)
     )
   limit 1;

  if v_existing_id is not null then
    update public.hub_doc_associations
       set doc_type = coalesce(nullif(p_doc_type, ''), doc_type),
           doc_number = coalesce(nullif(p_doc_number, ''), doc_number),
           doc_date = coalesce(nullif(p_doc_date, ''), doc_date),
           partner = coalesce(nullif(p_partner, ''), partner),
           reference = coalesce(nullif(p_reference, ''), reference),
           sede_code = coalesce(nullif(p_sede_code, ''), sede_code),
           taxable_amount = coalesce(p_taxable_amount, taxable_amount),
           total_amount = coalesce(p_total_amount, total_amount),
           attributed_amount = coalesce(p_attributed_amount, 0),
           status = p_status,
           source = coalesce(nullif(p_source, ''), source),
           reason = p_reason,
           author = p_author,
           updated_at = v_now
     where id = v_existing_id
     returning * into v_row;
    v_action := case when p_status = 'rejected' then 'reject_proposal' else 'update' end;
  else
    insert into public.hub_doc_associations (
      id, cantiere_id, doc_id, giobby_id, doc_type, doc_number, doc_date, partner, reference,
      sede_code, taxable_amount, total_amount, attributed_amount, status, source, reason, author, created_at, updated_at
    ) values (
      p_id, p_cantiere_id, coalesce(p_doc_id, ''), coalesce(p_giobby_id, ''), coalesce(p_doc_type, ''),
      coalesce(p_doc_number, ''), coalesce(p_doc_date, ''), coalesce(p_partner, ''), coalesce(p_reference, ''),
      coalesce(nullif(p_sede_code, ''), 'romagna'), p_taxable_amount, coalesce(p_total_amount, 0),
      coalesce(p_attributed_amount, 0), p_status, coalesce(nullif(p_source, ''), 'manual_hub'),
      p_reason, p_author, v_now, v_now
    )
    returning * into v_row;
    v_action := case
      when p_status = 'rejected' then 'reject_proposal'
      when p_source = 'proposal_confirmed' then 'confirm_proposal'
      else 'create'
    end;
  end if;

  insert into public.hub_doc_associations_audit (assoc_id, action, actor, reason, attributed_amount, payload, created_at)
  values (v_row.id, v_action, p_author, p_reason, v_row.attributed_amount, to_jsonb(v_row), v_now);

  return v_row;
end;
$$;

create or replace function public.rpc_revoke_hub_doc_association(
  p_hub_secret text,
  p_assoc_id text,
  p_reason text,
  p_actor text
)
returns public.hub_doc_associations
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_now timestamptz := now();
  v_row public.hub_doc_associations;
begin
  perform private.assert_hub_secret(p_hub_secret);

  if coalesce(trim(p_assoc_id), '') = '' or coalesce(trim(p_reason), '') = '' then
    raise exception 'INVALID_PARAMS: assoc_id and reason required';
  end if;

  update public.hub_doc_associations
     set status = 'revoked',
         revoked_by = p_actor,
         revoked_at = v_now,
         revoke_reason = p_reason,
         updated_at = v_now
   where id = p_assoc_id
   returning * into v_row;

  if v_row.id is null then
    raise exception 'NOT_FOUND: association not found';
  end if;

  insert into public.hub_doc_associations_audit (assoc_id, action, actor, reason, attributed_amount, payload, created_at)
  values (v_row.id, 'revoke', p_actor, p_reason, v_row.attributed_amount, to_jsonb(v_row), v_now);

  return v_row;
end;
$$;

grant execute on function public.rpc_list_hub_doc_associations(text) to anon, authenticated;
grant execute on function public.rpc_save_hub_doc_association(text, text, text, text, text, text, text, text, text, text, text, numeric, numeric, numeric, text, text, text, text, numeric) to anon, authenticated;
grant execute on function public.rpc_revoke_hub_doc_association(text, text, text, text) to anon, authenticated;

-- 4. DATI ESTRATTI DAL BACKUP (3 associazioni + 6 audit log)
INSERT INTO public.hub_doc_associations (id, cantiere_id, doc_id, giobby_id, doc_type, doc_number, doc_date, partner, reference, sede_code, taxable_amount, total_amount, attributed_amount, status, source, reason, author, created_at, updated_at, revoked_by, revoked_at, revoke_reason) VALUES ('assoc-7e6f8e66', 'TEST-C2', 'DOC-TEST-INT06B-1796713747849', '999991', 'FTV', 'T-01', '2026-12-08', 'Test Srl', '', 'romagna', NULL, '1000.00', '500.00', 'revoked', 'manual_hub', 'Test concorrente quota 50%', 'ADMIN_TEST', '2026-12-08 07:09:07.582518+00', '2026-12-08 07:09:07.777132+00', 'ADMIN_TEST', '2026-12-08 07:09:07.777132+00', 'Test revoca INT-06B') ON CONFLICT (id) DO NOTHING;
INSERT INTO public.hub_doc_associations (id, cantiere_id, doc_id, giobby_id, doc_type, doc_number, doc_date, partner, reference, sede_code, taxable_amount, total_amount, attributed_amount, status, source, reason, author, created_at, updated_at, revoked_by, revoked_at, revoke_reason) VALUES ('assoc-0d9ec73c', 'cantiere-ord-genesy-Q-1779376244104', 'DOC-DDT-5273', '5273', 'DDT', '', '', '', '', 'romagna', NULL, '9.42', '1.00', 'revoked', 'manual_hub', 'INT-06B redeploy persistence check', 'Cinzia', '2026-12-08 07:16:52.97081+00', '2026-12-08 07:19:53.524313+00', 'Cinzia', '2026-12-08 07:19:53.524313+00', 'Cleanup post INT-06B redeploy verification') ON CONFLICT (id) DO NOTHING;
INSERT INTO public.hub_doc_associations (id, cantiere_id, doc_id, giobby_id, doc_type, doc_number, doc_date, partner, reference, sede_code, taxable_amount, total_amount, attributed_amount, status, source, reason, author, created_at, updated_at, revoked_by, revoked_at, revoke_reason) VALUES ('assoc-359cf307', 'TEST-CONC-1', 'DOC-FTA-CONC-9999', '999998', 'FTA', 'C999', '', '', '', 'romagna', '100.00', '100.00', '70.00', 'revoked', 'manual_hub', 'Concurrent Test 1 | [RIGHE: 0:70.00@10]', 'Tester', '2026-12-08 11:35:35.486038+00', '2026-12-08 11:35:35.674573+00', 'Tester', '2026-12-08 11:35:35.674573+00', 'Cleanup concurrent test') ON CONFLICT (id) DO NOTHING;
INSERT INTO public.hub_doc_associations_audit (audit_id, assoc_id, action, actor, reason, attributed_amount, payload, created_at) VALUES ('1', 'assoc-7e6f8e66', 'create', 'ADMIN_TEST', 'Test concorrente quota 50%', '500.00', '{"id": "assoc-7e6f8e66", "author": "ADMIN_TEST", "doc_id": "DOC-TEST-INT06B-1796713747849", "reason": "Test concorrente quota 50%", "source": "manual_hub", "status": "active", "partner": "Test Srl", "doc_date": "2026-12-08", "doc_type": "FTV", "giobby_id": "999991", "reference": "", "sede_code": "romagna", "created_at": "2026-12-08T07:09:07.582518+00:00", "doc_number": "T-01", "revoked_at": null, "revoked_by": null, "updated_at": "2026-12-08T07:09:07.582518+00:00", "cantiere_id": "TEST-C2", "total_amount": 1000.00, "revoke_reason": null, "taxable_amount": null, "attributed_amount": 500.00}', '2026-12-08 07:09:07.582518+00') ON CONFLICT (audit_id) DO NOTHING;
INSERT INTO public.hub_doc_associations_audit (audit_id, assoc_id, action, actor, reason, attributed_amount, payload, created_at) VALUES ('2', 'assoc-7e6f8e66', 'revoke', 'ADMIN_TEST', 'Test revoca INT-06B', '500.00', '{"id": "assoc-7e6f8e66", "author": "ADMIN_TEST", "doc_id": "DOC-TEST-INT06B-1796713747849", "reason": "Test concorrente quota 50%", "source": "manual_hub", "status": "revoked", "partner": "Test Srl", "doc_date": "2026-12-08", "doc_type": "FTV", "giobby_id": "999991", "reference": "", "sede_code": "romagna", "created_at": "2026-12-08T07:09:07.582518+00:00", "doc_number": "T-01", "revoked_at": "2026-12-08T07:09:07.777132+00:00", "revoked_by": "ADMIN_TEST", "updated_at": "2026-12-08T07:09:07.777132+00:00", "cantiere_id": "TEST-C2", "total_amount": 1000.00, "revoke_reason": "Test revoca INT-06B", "taxable_amount": null, "attributed_amount": 500.00}', '2026-12-08 07:09:07.777132+00') ON CONFLICT (audit_id) DO NOTHING;
INSERT INTO public.hub_doc_associations_audit (audit_id, assoc_id, action, actor, reason, attributed_amount, payload, created_at) VALUES ('3', 'assoc-0d9ec73c', 'create', 'Cinzia', 'INT-06B redeploy persistence check', '1.00', '{"id": "assoc-0d9ec73c", "author": "Cinzia", "doc_id": "DOC-DDT-5273", "reason": "INT-06B redeploy persistence check", "source": "manual_hub", "status": "active", "partner": "", "doc_date": "", "doc_type": "DDT", "giobby_id": "5273", "reference": "", "sede_code": "romagna", "created_at": "2026-12-08T07:16:52.97081+00:00", "doc_number": "", "revoked_at": null, "revoked_by": null, "updated_at": "2026-12-08T07:16:52.97081+00:00", "cantiere_id": "cantiere-ord-genesy-Q-1779376244104", "total_amount": 9.42, "revoke_reason": null, "taxable_amount": null, "attributed_amount": 1.00}', '2026-12-08 07:16:52.97081+00') ON CONFLICT (audit_id) DO NOTHING;
INSERT INTO public.hub_doc_associations_audit (audit_id, assoc_id, action, actor, reason, attributed_amount, payload, created_at) VALUES ('4', 'assoc-0d9ec73c', 'revoke', 'Cinzia', 'Cleanup post INT-06B redeploy verification', '1.00', '{"id": "assoc-0d9ec73c", "author": "Cinzia", "doc_id": "DOC-DDT-5273", "reason": "INT-06B redeploy persistence check", "source": "manual_hub", "status": "revoked", "partner": "", "doc_date": "", "doc_type": "DDT", "giobby_id": "5273", "reference": "", "sede_code": "romagna", "created_at": "2026-12-08T07:16:52.97081+00:00", "doc_number": "", "revoked_at": "2026-12-08T07:19:53.524313+00:00", "revoked_by": "Cinzia", "updated_at": "2026-12-08T07:19:53.524313+00:00", "cantiere_id": "cantiere-ord-genesy-Q-1779376244104", "total_amount": 9.42, "revoke_reason": "Cleanup post INT-06B redeploy verification", "taxable_amount": null, "attributed_amount": 1.00}', '2026-12-08 07:19:53.524313+00') ON CONFLICT (audit_id) DO NOTHING;
INSERT INTO public.hub_doc_associations_audit (audit_id, assoc_id, action, actor, reason, attributed_amount, payload, created_at) VALUES ('5', 'assoc-359cf307', 'create', 'Tester', 'Concurrent Test 1 | [RIGHE: 0:70.00@10]', '70.00', '{"id": "assoc-359cf307", "author": "Tester", "doc_id": "DOC-FTA-CONC-9999", "reason": "Concurrent Test 1 | [RIGHE: 0:70.00@10]", "source": "manual_hub", "status": "active", "partner": "", "doc_date": "", "doc_type": "FTA", "giobby_id": "999998", "reference": "", "sede_code": "romagna", "created_at": "2026-12-08T11:35:35.486038+00:00", "doc_number": "C999", "revoked_at": null, "revoked_by": null, "updated_at": "2026-12-08T11:35:35.486038+00:00", "cantiere_id": "TEST-CONC-1", "total_amount": 100.00, "revoke_reason": null, "taxable_amount": 100.00, "attributed_amount": 70.00}', '2026-12-08 11:35:35.486038+00') ON CONFLICT (audit_id) DO NOTHING;
INSERT INTO public.hub_doc_associations_audit (audit_id, assoc_id, action, actor, reason, attributed_amount, payload, created_at) VALUES ('6', 'assoc-359cf307', 'revoke', 'Tester', 'Cleanup concurrent test', '70.00', '{"id": "assoc-359cf307", "author": "Tester", "doc_id": "DOC-FTA-CONC-9999", "reason": "Concurrent Test 1 | [RIGHE: 0:70.00@10]", "source": "manual_hub", "status": "revoked", "partner": "", "doc_date": "", "doc_type": "FTA", "giobby_id": "999998", "reference": "", "sede_code": "romagna", "created_at": "2026-12-08T11:35:35.486038+00:00", "doc_number": "C999", "revoked_at": "2026-12-08T11:35:35.674573+00:00", "revoked_by": "Tester", "updated_at": "2026-12-08T11:35:35.674573+00:00", "cantiere_id": "TEST-CONC-1", "total_amount": 100.00, "revoke_reason": "Cleanup concurrent test", "taxable_amount": 100.00, "attributed_amount": 70.00}', '2026-12-08 11:35:35.674573+00') ON CONFLICT (audit_id) DO NOTHING;
SELECT setval('public.hub_doc_associations_audit_audit_id_seq', COALESCE((SELECT MAX(audit_id) FROM public.hub_doc_associations_audit), 1), true);
