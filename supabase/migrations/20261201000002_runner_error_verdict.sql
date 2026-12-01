-- D3: the desktop runner reports RUNNER_ERROR when a pipe reader could not fully drain output
-- (partial output is kept instead of failing a correct program as WRONG_ANSWER). Extend the
-- verdict allow-lists so such an attempt can be stored. Backward compatible: existing values and
-- rows are unchanged.
ALTER TABLE public.submissions DROP CONSTRAINT IF EXISTS submissions_verdict_check;
ALTER TABLE public.submissions ADD CONSTRAINT submissions_verdict_check
  CHECK (verdict IN ('ACCEPTED','WRONG_ANSWER','COMPILE_ERROR','RUNTIME_ERROR','TIME_LIMIT_EXCEEDED','MEMORY_LIMIT_EXCEEDED','OUTPUT_LIMIT_EXCEEDED','JUDGE_UNAVAILABLE','SUBMISSION_FAILED','RUNNER_ERROR'));

ALTER TABLE public.submissions DROP CONSTRAINT IF EXISTS submissions_recheck_verdict_check;
ALTER TABLE public.submissions ADD CONSTRAINT submissions_recheck_verdict_check
  CHECK (recheck_verdict IS NULL OR recheck_verdict IN ('ACCEPTED','WRONG_ANSWER','COMPILE_ERROR','RUNTIME_ERROR','TIME_LIMIT_EXCEEDED','MEMORY_LIMIT_EXCEEDED','OUTPUT_LIMIT_EXCEEDED','JUDGE_UNAVAILABLE','SUBMISSION_FAILED','RUNNER_ERROR'));
