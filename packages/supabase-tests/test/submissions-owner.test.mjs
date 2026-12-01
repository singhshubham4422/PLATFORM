import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'node:crypto';

const url = process.env.SUPABASE_TEST_DATABASE_URL;
const pool = new pg.Pool({ connectionString: url });
const uid = () => crypto.randomUUID();

async function asUser(userId, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE authenticated');
    await c.query("SELECT set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: userId, role: 'authenticated' }),
    ]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

async function asService(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    await c.query("SELECT set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ role: 'service_role' }),
    ]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

const COLUMNS =
  'pack_id,course_id,question_id,language,source,source_sha256,verdict,passed,total,total_time_ms,results_json,started_at,finished_at,monotonic_seq,device_id';

function insertWithUser(explicitUser) {
  if (explicitUser) {
    // $1 user_id, $2 course, $3 question, $4 sha, $5 device
    return `INSERT INTO submissions(user_id,${COLUMNS}) VALUES($1,'pack@1',$2,$3,'PYTHON','print(1)',$4,'ACCEPTED',1,1,1,'[]',now(),now(),1,$5) RETURNING user_id`;
  }
  return `INSERT INTO submissions(${COLUMNS}) VALUES('pack@1',$1,$2,'PYTHON','print(1)',$3,'ACCEPTED',1,1,1,'[]',now(),now(),1,$4) RETURNING user_id`;
}

async function fixture() {
  const org = uid();
  const studentA = uid();
  const studentB = uid();
  const cls = uid();
  const course = uid();
  const question = uid();
  await pool.query('INSERT INTO organizations(id,name,slug) VALUES($1,$2,$3)', [
    org,
    'Owner Check Org',
    `oc-${org.slice(0, 8)}`,
  ]);
  for (const id of [studentA, studentB]) {
    await pool.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [
      id,
      `${id}@fixture.invalid`,
    ]);
    await pool.query(
      'INSERT INTO profiles(id,organization_id,role,full_name,email) VALUES($1,$2,$3,$4,$5)',
      [id, org, 'STUDENT', 'Student', `${id}@fixture.invalid`],
    );
  }
  await pool.query('INSERT INTO classes(id,organization_id,name,code) VALUES($1,$2,$3,$4)', [
    cls,
    org,
    'Owner Class',
    `oc-${cls.slice(0, 8)}`,
  ]);
  await pool.query("INSERT INTO class_members(class_id,user_id,role) VALUES($1,$2,'STUDENT')", [cls, studentA]);
  await pool.query("INSERT INTO courses(id,organization_id,title,languages,status) VALUES($1,$2,'Owner Course',ARRAY['PYTHON'],'PUBLISHED')", [course, org]);
  await pool.query('INSERT INTO class_courses(class_id,course_id) VALUES($1,$2)', [cls, course]);
  await pool.query("INSERT INTO questions(id,course_id,title,statement_md,difficulty) VALUES($1,$2,'Owner Q','Statement','EASY')", [question, course]);
  return { org, studentA, studentB, course, question };
}

async function cleanup({ org, studentA, studentB }) {
  await pool.query('DELETE FROM submissions WHERE organization_id=$1', [org]);
  await pool.query('DELETE FROM classes WHERE organization_id=$1', [org]);
  await pool.query('DELETE FROM questions WHERE course_id IN (SELECT id FROM courses WHERE organization_id=$1)', [org]);
  await pool.query('DELETE FROM courses WHERE organization_id=$1', [org]);
  await pool.query('DELETE FROM profiles WHERE id=ANY($1::uuid[])', [[studentA, studentB]]);
  await pool.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [[studentA, studentB]]);
  await pool.query('DELETE FROM organizations WHERE id=$1', [org]);
}

const sha = 'a'.repeat(64);

test('an explicit user_id for another student is rejected with OWNER_MISMATCH', { skip: !url }, async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      asUser(f.studentA, (c) =>
        c.query(insertWithUser(true), [f.studentB, f.course, f.question, sha, uid()]),
      ),
      (e) => e.code === '42501' && /OWNER_MISMATCH/.test(e.message),
    );
    const count = await pool.query('SELECT COUNT(*)::int AS n FROM submissions WHERE organization_id=$1', [f.org]);
    assert.equal(count.rows[0].n, 0);
  } finally {
    await cleanup(f);
  }
});

test('an old client that sends no user_id is bound to the authenticated user', { skip: !url }, async () => {
  const f = await fixture();
  try {
    const res = await asUser(f.studentA, (c) =>
      c.query(insertWithUser(false), [f.course, f.question, sha, uid()]),
    );
    assert.equal(res.rows[0].user_id, f.studentA);
  } finally {
    await cleanup(f);
  }
});

test('an explicit user_id matching the authenticated user is accepted', { skip: !url }, async () => {
  const f = await fixture();
  try {
    const res = await asUser(f.studentA, (c) =>
      c.query(insertWithUser(true), [f.studentA, f.course, f.question, sha, uid()]),
    );
    assert.equal(res.rows[0].user_id, f.studentA);
  } finally {
    await cleanup(f);
  }
});

test('the service-role server path may set an explicit owner', { skip: !url }, async () => {
  const f = await fixture();
  try {
    const res = await asService((c) =>
      c.query(insertWithUser(true), [f.studentB, f.course, f.question, sha, uid()]),
    );
    assert.equal(res.rows[0].user_id, f.studentB);
  } finally {
    await cleanup(f);
  }
});
