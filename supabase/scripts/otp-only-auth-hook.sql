-- Custom Access Token Hook & RLS helper enforcing Email OTP-only authentication.
-- Evaluate and test locally before enabling in Supabase Dashboard -> Authentication -> Hooks.
--
-- In Supabase Auth (GoTrue):
--   - Email OTP sign-in: authentication_method = 'otp', claims.amr = [{"method": "otp", "timestamp": ...}]
--   - Token refresh:     authentication_method = 'token_refresh', claims.amr preserves original session method(s)
--   - Password sign-in:  authentication_method = 'password', claims.amr = [{"method": "password", "timestamp": ...}]
--
-- Note: Refreshing a session created via OTP keeps "otp" in claims.amr and sets authentication_method = 'token_refresh'.
-- Refreshing a legacy password session still has "password" in claims.amr, so it is rejected here too.

CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  auth_method text;
  amr jsonb;
  has_otp boolean := false;
  has_forbidden boolean := false;
BEGIN
  auth_method := COALESCE(event->>'authentication_method', '');
  amr := COALESCE(event->'claims'->'amr', '[]'::jsonb);

  IF auth_method NOT IN ('otp', 'token_refresh') THEN
    RETURN jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'Only email one-time code authentication is permitted.'
      )
    );
  END IF;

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

  RETURN event;
END;
$$;

REVOKE ALL ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;

-- Optional database-level defense helper: verifies the JWT's amr claim originated from OTP.
CREATE OR REPLACE FUNCTION public.rls_is_otp_session()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->'amr', '[]'::jsonb)
    ) AS elem
    WHERE elem->>'method' = 'otp'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->'amr', '[]'::jsonb)
    ) AS elem
    WHERE COALESCE(elem->>'method', '') NOT IN ('otp', 'token_refresh')
  );
$$;
