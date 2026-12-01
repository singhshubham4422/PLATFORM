-- Enforce owner scoping on direct PostgREST inserts into public.submissions:
-- reject any non-service_role insert whose explicit user_id does not match auth.uid().
CREATE OR REPLACE FUNCTION public.submissions_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  caller_role text;
  org_id uuid;
  q_course uuid;
BEGIN
  caller_role := coalesce(auth.role(), '');
  IF caller_role <> 'service_role' THEN
    IF NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'OWNER_MISMATCH' USING ERRCODE = '42501';
    END IF;
    NEW.user_id := auth.uid();
  END IF;
  SELECT p.organization_id INTO org_id FROM public.profiles p WHERE p.id = NEW.user_id AND p.status = 'ACTIVE';
  IF NOT FOUND AND caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'PROFILE_REQUIRED' USING ERRCODE = '42501';
  END IF;
  SELECT q.course_id INTO q_course FROM public.questions q WHERE q.id = NEW.question_id;
  IF q_course IS DISTINCT FROM NEW.course_id THEN
    RAISE EXCEPTION 'QUESTION_COURSE_MISMATCH' USING ERRCODE = '23514';
  END IF;
  IF org_id IS NULL THEN
    SELECT c.organization_id INTO org_id FROM public.courses c WHERE c.id = NEW.course_id;
  END IF;
  NEW.organization_id := org_id;
  NEW.received_at := now();
  IF caller_role <> 'service_role' THEN
    NEW.late_status := NULL;
    NEW.recheck_status := 'NOT_REQUIRED';
    NEW.recheck_verdict := NULL;
    NEW.recheck_passed := NULL;
    NEW.recheck_total := NULL;
    NEW.recheck_at := NULL;
  END IF;
  IF NEW.assessment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.assessments a
    WHERE a.id = NEW.assessment_id AND a.course_id = NEW.course_id AND NEW.question_id = ANY(a.question_ids)
  ) THEN
    RAISE EXCEPTION 'QUESTION_NOT_IN_ASSESSMENT' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
