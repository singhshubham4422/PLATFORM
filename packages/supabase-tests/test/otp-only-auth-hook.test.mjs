import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_TEST_DATABASE_URL;

test('custom_access_token_hook allows OTP + refresh and rejects password/oauth/anonymous', { skip: !dbUrl }, async () => {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query('DO $$ BEGIN CREATE ROLE supabase_auth_admin; EXCEPTION WHEN duplicate_object THEN NULL; END $$;');
    const sql = readFileSync(resolve('../../supabase/scripts/otp-only-auth-hook.sql'), 'utf8');
    await client.query(sql);

    // 1. Email OTP login -> allowed
    const otpEvent = {
      authentication_method: 'otp',
      claims: { sub: 'u1', amr: [{ method: 'otp', timestamp: 1700000000 }] },
    };
    const r1 = await client.query('SELECT public.custom_access_token_hook($1::jsonb) AS res', [JSON.stringify(otpEvent)]);
    assert.equal(r1.rows[0].res.error, undefined);
    assert.deepEqual(r1.rows[0].res.claims, otpEvent.claims);

    // 2. Token refresh of an OTP session -> allowed
    const refreshOtpEvent = {
      authentication_method: 'token_refresh',
      claims: { sub: 'u1', amr: [{ method: 'otp', timestamp: 1700000000 }] },
    };
    const r2 = await client.query('SELECT public.custom_access_token_hook($1::jsonb) AS res', [JSON.stringify(refreshOtpEvent)]);
    assert.equal(r2.rows[0].res.error, undefined);

    // 3. Password login -> rejected 403
    const pwEvent = {
      authentication_method: 'password',
      claims: { sub: 'u1', amr: [{ method: 'password', timestamp: 1700000000 }] },
    };
    const r3 = await client.query('SELECT public.custom_access_token_hook($1::jsonb) AS res', [JSON.stringify(pwEvent)]);
    assert.equal(r3.rows[0].res.error.http_code, 403);

    // 4. Token refresh of a pre-hook session (missing/non-otp amr) -> allowed so stay-signed-in isn't broken
    for (const amr of [null, 'scalar', [], [{ method: 'password', timestamp: 1700000000 }]]) {
      const refreshEv = {
        authentication_method: 'token_refresh',
        claims: { sub: 'u1', amr },
      };
      const r4 = await client.query('SELECT public.custom_access_token_hook($1::jsonb) AS res', [JSON.stringify(refreshEv)]);
      assert.equal(r4.rows[0].res.error, undefined);
    }

    // 5. OAuth / anonymous / recovery / null amr on otp -> rejected 403 without throwing
    for (const method of ['oauth', 'anonymous', 'recovery', 'sso']) {
      const ev = {
        authentication_method: method,
        claims: { sub: 'u1', amr: [{ method, timestamp: 1700000000 }] },
      };
      const r = await client.query('SELECT public.custom_access_token_hook($1::jsonb) AS res', [JSON.stringify(ev)]);
      assert.equal(r.rows[0].res.error.http_code, 403, `${method} must be rejected`);
    }
    const nullAmrOtp = { authentication_method: 'otp', claims: { sub: 'u1', amr: null } };
    const rNull = await client.query('SELECT public.custom_access_token_hook($1::jsonb) AS res', [JSON.stringify(nullAmrOtp)]);
    assert.equal(rNull.rows[0].res.error.http_code, 403);
  } finally {
    await client.end();
  }
});
