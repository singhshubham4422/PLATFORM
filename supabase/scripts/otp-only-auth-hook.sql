-- Custom Access Token Hook & RLS helper enforcing Email OTP-only authentication.
-- IMPORTANT: Real GoTrue integration tests require Docker/Supabase CLI and have NOT been run
-- yet. Do NOT enable in production until verified against a real local GoTrue instance.
--
-- Fixes applied:
--   - Guarded against JSON null / non-array `claims.amr` (never raises scalar-element error).
--   - Changed to SECURITY INVOKER with explicit `GRANT USAGE ON SCHEMA public TO supabase_auth_admin`.
--   - Allows `token_refresh` when an existing session lacks `amr` or was created before rollout,
--     while blocking non-OTP initial sign-ins (`password`, `oauth`, `anonymous`, etc.).

CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  auth_method text;
  amr jsonb;
  has_otp boolean := false;
  has_forbidden boolean := false;
BEGIN
  auth_method := COALESCE(event->>'authentication_method', '');
  amr := event->'claims'->'amr';
  IF amr IS NULL OR jsonb_typeof(amr) <> 'array' THEN
    amr := '[]'::jsonb;
  END IF;

  IF auth_method NOT IN ('otp', 'token_refresh') THEN
    RETURN jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'Only email one-time code authentication is permitted.'
      )
    );
  END IF;

  IF auth_method = 'otp' THEN
    SELECT
      bool_or(elem->>'method' = 'otp'),
      bool_or(COALESCE(elem->>'method', '') NOT IN ('otp', 'token_refresh'))
    INTO has_otp, has_forbidden
    FROM jsonb_array_elements(amr) AS elem;

    IF COALESCE(has_forbidden, false) OR NOT COALESCE(has_otp, false) THEN
      RETURN jsonb_build_object(
        'error', jsonb_build_object(
          'http_code', 403,
          'message', 'Only email one-time code authentication is permitted.'
        )
      );
    END IF;
  END IF;

  RETURN event;
END;
$$;

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
REVOKE ALL ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;

-- Optional database-level defense helper: verifies the JWT's amr claim originated from OTP.
-- Note: no RLS policy currently references this helper; wire it into policies only after
-- verifying real GoTrue `amr` claims for all OTP, magic-link, and refresh flows.
CREATE OR REPLACE FUNCTION public.rls_is_otp_session()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH claims AS (
    SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->'amr', '[]'::jsonb) AS amr
  ),
  arr AS (
    SELECT CASE WHEN jsonb_typeof(amr) = 'array' THEN amr ELSE '[]'::jsonb END AS amr FROM claims
  )
  SELECT EXISTS (
    SELECT 1 FROM arr, jsonb_array_elements(arr.amr) AS elem WHERE elem->>'method' = 'otp'
  )
  AND NOT EXISTS (
    SELECT 1 FROM arr, jsonb_array_elements(arr.amr) AS elem
    WHERE COALESCE(elem->>'method', '') NOT IN ('otp', 'token_refresh')
  );
$$;
