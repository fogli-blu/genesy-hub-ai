-- Schema Supabase per persistenza multi-PC e Cloud di Storico AI e Genesy Hub Store
-- Eseguire nel SQL Editor del progetto Supabase Hub AI (HUB_SUPABASE_URL).
-- Prima di eseguire, sostituisci 'IL_TUO_HUB_ASSOC_SECRET' con il valore della tua variabile HUB_ASSOC_SECRET.

CREATE SCHEMA IF NOT EXISTS private;

CREATE TABLE IF NOT EXISTS private.gh_secrets (
  key text PRIMARY KEY,
  value text NOT NULL
);

ALTER TABLE private.gh_secrets ENABLE ROW LEVEL SECURITY;

-- Inserisci/aggiorna il segreto condiviso (sostituisci il valore prima di eseguire)
INSERT INTO private.gh_secrets (key, value)
VALUES ('hub_assoc_secret', 'IL_TUO_HUB_ASSOC_SECRET')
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
