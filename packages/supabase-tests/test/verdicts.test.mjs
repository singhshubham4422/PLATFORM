import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = process.env.SUPABASE_TEST_DATABASE_URL;
const pool = new pg.Pool({ connectionString: url });

async function constraintDef(name) {
  const { rows } = await pool.query(
    `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = 'public.submissions'::regclass AND conname = $1`,
    [name],
  );
  return rows[0]?.def ?? '';
}

test('submissions verdict CHECK accepts RUNNER_ERROR and keeps existing verdicts', { skip: !url }, async () => {
  const def = await constraintDef('submissions_verdict_check');
  assert.match(def, /RUNNER_ERROR/);
  for (const verdict of [
    'ACCEPTED',
    'WRONG_ANSWER',
    'COMPILE_ERROR',
    'RUNTIME_ERROR',
    'TIME_LIMIT_EXCEEDED',
    'MEMORY_LIMIT_EXCEEDED',
    'OUTPUT_LIMIT_EXCEEDED',
    'JUDGE_UNAVAILABLE',
    'SUBMISSION_FAILED',
  ]) {
    assert.match(def, new RegExp(verdict), `existing verdict ${verdict} must remain allowed`);
  }
});

test('recheck_verdict CHECK accepts RUNNER_ERROR too', { skip: !url }, async () => {
  const def = await constraintDef('submissions_recheck_verdict_check');
  assert.match(def, /RUNNER_ERROR/);
});
