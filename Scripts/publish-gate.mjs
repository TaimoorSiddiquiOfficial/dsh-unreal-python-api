#!/usr/bin/env node
// The publish gate: a tag may only reach npm when its commit is on `main` and
// the commit's CI run finished green. A version-only race guard is not enough:
// a tag on an unwanted branch, or on a red commit, must never publish.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function summariseRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return { state: 'missing', run: null };
  const failed = runs.find((run) => run.status === 'completed' && run.conclusion !== 'success');
  if (failed) return { state: 'failed', run: failed };
  const success = runs.find((run) => run.status === 'completed' && run.conclusion === 'success');
  if (success) return { state: 'success', run: success };
  return { state: 'pending', run: runs[0] };
}

function git(args, options = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
}

export function assertOnMain(sha, fetch = () => git(['fetch', '--no-tags', '--quiet', 'origin', 'main'])) {
  fetch();
  try {
    git(['merge-base', '--is-ancestor', sha, 'FETCH_HEAD']);
    return true;
  } catch {
    return false;
  }
}

export function runsForCommit(sha, { repo, token, workflow = 'CI' } = {}) {
  const args = ['run', 'list', '--commit', sha, '--workflow', workflow, '--limit', '20', '--json', 'databaseId,status,conclusion,headSha'];
  if (repo) args.push('-R', repo);
  const env = { ...process.env };
  if (token) env.GH_TOKEN = token;
  const output = execFileSync('gh', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(output);
}

export function waitForCI(sha, { repo, token, workflow = 'CI', timeoutSeconds = 900, intervalSeconds = 20, runs, now = Date.now, sleep } = {}) {
  const read = runs ?? (() => runsForCommit(sha, { repo, token, workflow }));
  const pause = sleep ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const deadline = now() + timeoutSeconds * 1000;
  for (;;) {
    const verdict = summariseRuns(read());
    if (verdict.state === 'success') return { ok: true, ...verdict };
    if (verdict.state === 'failed') return { ok: false, ...verdict };
    if (now() >= deadline) return { ok: false, state: 'timeout', run: verdict.run };
    pause(Math.max(0, Math.min(intervalSeconds, 20) * 1000));
  }
}

function parseArgs(argv) {
  const options = { timeoutSeconds: 900, intervalSeconds: 20 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--sha') options.sha = argv[++index];
    else if (arg === '--timeout') options.timeoutSeconds = Number(argv[++index]);
    else if (arg === '--interval') options.intervalSeconds = Number(argv[++index]);
    else if (arg === '--repo') options.repo = argv[++index];
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseArgs(process.argv.slice(2));
  const sha = options.sha ?? process.env.GITHUB_SHA;
  if (!sha) {
    console.error('publish-gate: no commit to check');
    process.exit(2);
  }
  if (!assertOnMain(sha)) {
    console.error(`publish-gate: ${sha} is not an ancestor of origin/main; refusing to publish`);
    process.exit(1);
  }
  console.log(`publish-gate: ${sha} is on main`);
  const verdict = waitForCI(sha, {
    repo: options.repo ?? process.env.GITHUB_REPOSITORY,
    token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
    timeoutSeconds: options.timeoutSeconds,
    intervalSeconds: options.intervalSeconds,
  });
  if (!verdict.ok) {
    const detail = verdict.run ? `run ${verdict.run.databaseId} ${verdict.run.status}/${verdict.run.conclusion}` : 'no CI run found';
    console.error(`publish-gate: CI is not green for ${sha} (${verdict.state}: ${detail})`);
    process.exit(1);
  }
  console.log(`publish-gate: CI run ${verdict.run.databaseId} succeeded for ${sha}`);
}
