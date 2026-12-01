#!/usr/bin/env node
// CI security checks:
// 1. Fail if sensitive or local-only files (.local/, answers, keys, .env) are tracked.
// 2. Scan tracked files for high-confidence leaked secrets.
// 3. Reject AI co-author trailers on new commits only (without failing on old history).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

let failed = false;
function fail(msg) {
  console.error(`[security-check] FAIL: ${msg}`);
  failed = true;
}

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
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{20,}/,
  },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{36,}\b/ },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { name: 'Brevo API key', re: /\bxkeysib-[a-f0-9]{64}-[A-Za-z0-9]+\b/ },
  { name: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'OpenAI API key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/ },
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

// 3. AI co-author / trailer check on new commits only.
// Baseline commit 896d73b is the last commit before this check was introduced.
const BASELINE_COMMIT = '896d73b78c9457133126d44fd6b0bb2d882b8586';
let range = `${BASELINE_COMMIT}..HEAD`;
const baseSha = process.env.CI_COMMIT_BASE_SHA;
const headSha = process.env.CI_COMMIT_HEAD_SHA || 'HEAD';
if (baseSha && !/^0+$/.test(baseSha)) {
  range = `${baseSha}..${headSha}`;
}

try {
  const commits = git(['rev-list', range]).split(/\r?\n/).filter(Boolean);
  const badTrailerRe =
    /(?:^|\n)\s*(?:Co-Authored-By:\s*.*(?:Claude|Anthropic|OpenAI|GPT|Codex|Copilot|Gemini|Cursor)|Generated with\b)/im;
  for (const sha of commits) {
    // Only check commits after BASELINE_COMMIT if BASELINE_COMMIT is an ancestor
    const msg = git(['log', '-1', '--format=%an <%ae> | %cn <%ce>%n%B', sha]);
    if (badTrailerRe.test(msg)) {
      fail(`commit ${sha.slice(0, 7)} contains a forbidden AI trailer or attribution`);
    }
    if (/(Claude|Anthropic)/i.test(msg.split('\n')[0])) {
      fail(`commit ${sha.slice(0, 7)} uses a forbidden AI author/committer identity`);
    }
  }
  console.log(`[security-check] checked ${commits.length} commit(s) in ${range}`);
} catch (err) {
  console.log(`[security-check] skipped commit range check (${err instanceof Error ? err.message : String(err)})`);
}

if (failed) {
  process.exit(1);
}
console.log(`[security-check] OK (${tracked.length} tracked files scanned)`);
