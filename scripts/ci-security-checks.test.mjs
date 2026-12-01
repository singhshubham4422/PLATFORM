import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evaluateCommits, EXPECTED_IDENT } from './ci-security-checks.mjs';

const GOOD = { name: 'singhshubham4422', email: 'ss4422@srmist.edu.in' };

function run(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cicheck-'));
  run(dir, ['init', '-q', '-b', 'main']);
  run(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function commit(dir, subject, { ident = GOOD, body = '' } = {}) {
  writeFileSync(path.join(dir, 'f.txt'), `${Math.random()}`);
  run(dir, ['add', 'f.txt']);
  const msg = body ? `${subject}\n\n${body}` : subject;
  execFileSync(
    'git',
    ['-c', `user.name=${ident.name}`, '-c', `user.email=${ident.email}`, 'commit', '-q', '-m', msg],
    { cwd: dir, stdio: 'ignore' },
  );
  return run(dir, ['rev-parse', 'HEAD']);
}

const runner = (dir) => (args) => run(dir, args);

test('EXPECTED_IDENT is singhshubham4422 <ss4422@srmist.edu.in>', () => {
  assert.equal(`${GOOD.name} <${GOOD.email}>`, EXPECTED_IDENT);
});

test('a good range reports the commit count and no failures', () => {
  const dir = repo();
  try {
    const base = commit(dir, 'chore: baseline');
    commit(dir, 'feat: add a thing');
    const { count, failures } = evaluateCommits(runner(dir), `${base}..HEAD`);
    assert.equal(count, 1);
    assert.deepEqual(failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-conforming author/committer identity fails', () => {
  const dir = repo();
  try {
    const base = commit(dir, 'chore: baseline');
    commit(dir, 'feat: x', { ident: { name: 'Mallory', email: 'bad@example.com' } });
    const { failures } = evaluateCommits(runner(dir), `${base}..HEAD`);
    assert.ok(failures.some((f) => f.includes('author')), failures.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a subject without a conventional prefix fails', () => {
  const dir = repo();
  try {
    const base = commit(dir, 'chore: baseline');
    commit(dir, 'oops no prefix');
    const { failures } = evaluateCommits(runner(dir), `${base}..HEAD`);
    assert.ok(failures.some((f) => f.includes('conventional prefix')), failures.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a forbidden AI trailer fails', () => {
  const dir = repo();
  try {
    const base = commit(dir, 'chore: baseline');
    commit(dir, 'feat: x', { body: 'Co-Authored-By: Claude <noreply@anthropic.com>' });
    const { failures } = evaluateCommits(runner(dir), `${base}..HEAD`);
    assert.ok(failures.some((f) => f.includes('AI trailer')), failures.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreachable base fails closed (throws)', () => {
  const dir = repo();
  try {
    commit(dir, 'chore: baseline');
    commit(dir, 'feat: x');
    assert.throws(() =>
      evaluateCommits(runner(dir), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef..HEAD'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
