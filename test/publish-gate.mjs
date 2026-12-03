import assert from 'node:assert/strict';
import { summariseRuns, waitForCI } from '../Scripts/publish-gate.mjs';

// summariseRuns: a run list becomes one verdict.
assert.deepEqual(summariseRuns([]), { state: 'missing', run: null });
const success = { databaseId: 1, status: 'completed', conclusion: 'success' };
assert.equal(summariseRuns([success]).state, 'success');
assert.equal(summariseRuns([{ databaseId: 2, status: 'completed', conclusion: 'failure' }]).state, 'failed');
assert.equal(summariseRuns([{ databaseId: 3, status: 'completed', conclusion: 'cancelled' }]).state, 'failed');
assert.equal(summariseRuns([{ databaseId: 4, status: 'in_progress', conclusion: null }]).state, 'pending');
assert.equal(summariseRuns([success, { databaseId: 5, status: 'completed', conclusion: 'failure' }]).state, 'failed',
  'a red run wins over a green one');
console.log('ok 1 - run lists become success, failed, pending or missing');

// waitForCI: polls until a decision, never guesses.
let calls = 0;
const sequence = [[{ status: 'queued', conclusion: null }], [{ status: 'in_progress', conclusion: null }], [success]];
const verdict = waitForCI('abc', { runs: () => sequence[Math.min(calls++, sequence.length - 1)], timeoutSeconds: 60, sleep: () => {} });
assert.equal(verdict.ok, true);
assert.equal(verdict.run.databaseId, 1);
assert.equal(calls, 3);
console.log('ok 2 - waitForCI polls through queued and in-progress to success');

const failed = waitForCI('abc', { runs: () => [{ databaseId: 7, status: 'completed', conclusion: 'failure' }], sleep: () => {} });
assert.equal(failed.ok, false);
assert.equal(failed.state, 'failed');
console.log('ok 3 - a red CI run fails the gate');

let clock = 0;
const timedOut = waitForCI('abc', { runs: () => [], timeoutSeconds: 30, intervalSeconds: 10, now: () => clock, sleep: (ms) => { clock += ms; } });
assert.equal(timedOut.ok, false);
assert.equal(timedOut.state, 'timeout');
console.log('ok 4 - a missing CI run times out instead of publishing');

console.log('PUBLISH GATE OK');
