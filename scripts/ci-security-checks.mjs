#!/usr/bin/env node
// CI security & integrity checks (fail-closed):
// 1. Fail if sensitive or local-only files (.local/, answers, keys, .env) are tracked.
// 2. Scan tracked files for high-confidence leaked secrets (including Supabase service_role JWTs, SMTP, OCI/private keys).
// 3. Verify desktop app version parity across package.json, tauri.conf.json, and Cargo.toml.
// 4. Verify new commits (since BASELINE_COMMIT, or PR/push range): identity, conventional prefix, no AI trailers.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

export const BASELINE_COMMIT = '6e626873a24cfc061992e8986e3197485c6e61a8';
export const EXPECTED_IDENT = 'singhshubham4422 <ss4422@srmist.edu.in>';
export const CONVENTIONAL_RE = /^(?:feat|fix|perf|refactor|test|docs|ci|build|chore)(?:\([^)]+\))?(?:!)?: \S/;
export const BAD_TRAILER_RE =
  /(?:^|\n)\s*(?:Co-Authored-By:\s*.*(?:Claude|Anthropic|OpenAI|GPT|Codex|Copilot|Gemini|Cursor)|Generated with\b)/im;

/**
 * Evaluates every commit in `range` for identity, conventional prefix and AI trailers.
 * `runGit(args) => string` must throw on failure (e.g. an unreachable base), which the caller
 * treats as a fail-closed error. Returns the number of commits checked and any failure messages.
 */
export function evaluateCommits(runGit, range) {
  const raw = runGit(['rev-list', range]);
  const commits = raw ? raw.split(/\r?\n/).filter(Boolean) : [];
  const failures = [];
  for (const sha of commits) {
    const meta = runGit(['log', '-1', '--format=%an <%ae>%n%cn <%ce>%n%s%n%B', sha]);
    const [author, committer, subject, ...bodyLines] = meta.split('\n');
    const body = bodyLines.join('\n');
    if (author !== EXPECTED_IDENT) {
      failures.push(`commit ${sha.slice(0, 7)} author '${author}' != '${EXPECTED_IDENT}'`);
    }
    if (committer !== EXPECTED_IDENT) {
      failures.push(`commit ${sha.slice(0, 7)} committer '${committer}' != '${EXPECTED_IDENT}'`);
    }
    if (!CONVENTIONAL_RE.test(subject)) {
      failures.push(`commit ${sha.slice(0, 7)} subject '${subject}' does not use a conventional prefix`);
    }
    if (BAD_TRAILER_RE.test(body) || /(Claude|Anthropic)/i.test(meta)) {
      failures.push(`commit ${sha.slice(0, 7)} contains a forbidden AI trailer or attribution`);
    }
  }
  return { count: commits.length, failures };
}

export function computeRange(env = process.env) {
  const eventName = env.CI_EVENT_NAME || '';
  const prBase = env.CI_PR_BASE_SHA || '';
  const prHead = env.CI_PR_HEAD_SHA || '';
  const pushBase = env.CI_COMMIT_BASE_SHA || '';
  const pushHead = env.CI_COMMIT_HEAD_SHA || 'HEAD';

  if (eventName === 'pull_request' && prBase && prHead) {
    return `${prBase}..${prHead}`;
  }
  if (pushBase && !/^0+$/.test(pushBase)) {
    // Clamp to BASELINE_COMMIT if pushBase is an ancestor of BASELINE_COMMIT.
    let useBase = pushBase;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', pushBase, BASELINE_COMMIT], { stdio: 'ignore' });
      useBase = BASELINE_COMMIT;
    } catch {
      // pushBase is newer than BASELINE_COMMIT (or unrelated); check from pushBase.
    }
    return `${useBase}..${pushHead}`;
  }
  return `${BASELINE_COMMIT}..${pushHead}`;
}

function main() {
  let failed = false;
  const fail = (msg) => {
    console.error(`[security-check] FAIL: ${msg}`);
    failed = true;
  };

  // 1. Tracked-file leak check
  const tracked = git(['ls-files']).split(/\r?\n/).filter(Boolean);
  const forbiddenPaths = [
    /^\.local\//,
    /(^|\/)\.env(\.|$)/,
    /^content\/j-platform-question-bank\/questions\.json$/,
    /\.(pem|key|p12|pfx)$/i,
    /(^|\/)pack\.(key|priv)$/i,
  ];
  const allowedEnv = new Set(['.env.example']);

  for (const file of tracked) {
    if (allowedEnv.has(path.basename(file))) continue;
    for (const re of forbiddenPaths) {
      if (re.test(file)) {
        fail(`forbidden file is tracked in git: ${file}`);
      }
    }
  }

  // 2. High-confidence secret scan across tracked files
  const secretPatterns = [
    {
      name: 'Private key block',
      re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{20,}/,
    },
    { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{36,}\b/ },
    { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
    { name: 'Brevo API key', re: /\bxkeysib-[a-f0-9]{64}-[A-Za-z0-9]+\b/ },
    { name: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
    { name: 'OpenAI API key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/ },
    { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
    { name: 'SMTP URL with credentials', re: /\bsmtps?:\/\/[^:\s/]+:[^@\s/]+@[^\s/]+/i },
    {
      name: 'Supabase service_role JWT',
      re: /\beyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]*InJvbGUiOiJzZXJ2aWNlX3JvbGUi[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/,
    },
  ];

  for (const file of tracked) {
    let buf;
    try {
      buf = readFileSync(file);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // skip binary
    const text = buf.toString('utf8');
    for (const { name, re } of secretPatterns) {
      if (re.test(text)) {
        fail(`${name} matched in tracked file: ${file}`);
      }
    }
  }

  // 3. Desktop version parity check
  try {
    const pkgVer = JSON.parse(readFileSync('apps/student-desktop/package.json', 'utf8')).version;
    const tauriVer = JSON.parse(readFileSync('apps/student-desktop/src-tauri/tauri.conf.json', 'utf8')).version;
    const cargoToml = readFileSync('apps/student-desktop/src-tauri/Cargo.toml', 'utf8');
    const cargoVer = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    if (!pkgVer || pkgVer !== tauriVer || pkgVer !== cargoVer) {
      fail(`version mismatch: package.json=${pkgVer}, tauri.conf.json=${tauriVer}, Cargo.toml=${cargoVer}`);
    }
  } catch (err) {
    fail(`could not verify desktop version parity: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. Commit identity, conventional prefix, and AI trailer check (FAIL CLOSED).
  const range = computeRange();
  try {
    const { count, failures } = evaluateCommits(git, range);
    for (const f of failures) fail(f);
    console.log(`[security-check] checked ${count} commit(s) in ${range}`);
  } catch (err) {
    fail(`commit range check failed (${range}): ${err instanceof Error ? err.message : String(err)}`);
  }

  if (failed) {
    process.exit(1);
  }
  console.log(`[security-check] OK (${tracked.length} tracked files scanned)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
