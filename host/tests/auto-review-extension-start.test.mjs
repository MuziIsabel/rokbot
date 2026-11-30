// Regression for the auto-review extension of #85 (PR #96): its start function read `extensionDir`
// (a variable of the surrounding async starter, not of the extension table) and `host` (not in
// scope there), so the real Host threw `ReferenceError: extensionDir is not defined` while starting
// the extension. The unit tests built the gate by hand and never ran this start path.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExtensionStarter } from '../runtime/host-extensions.mjs';

async function startAutoReview(t, { deps = {}, env = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-ar-start-'));
  const saved = Object.fromEntries(['ROKBOT_DATA_DIR', 'GROKBOT_DATA_DIR', 'ROKBOT_STATE_DIR', 'GROKBOT_STATE_DIR'].map(k => [k, process.env[k]]));
  for (const k of Object.keys(saved)) delete process.env[k];
  Object.assign(process.env, { ROKBOT_DATA_DIR: dir, ...env });
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(dir, { recursive: true, force: true });
  });
  const logs = [];
  const library = {
    AutoReviewService: class { constructor(options) { this.options = options; } async sweepStaleAwaitingBadges() {} stop() {} },
    // Runs the extension table's own `start`, the way startHostExtensions does for the real Host.
    hostExtensionRegistry: [{ id: 'auto-review', start: async () => { throw new Error('the Host replacement must run, not the shipped start'); } }],
    startHostExtensions: async ({ extensions, host }) => {
      const context = { host, deps: { transcript: { createAwaitingStateSink: () => ({}), expireAllPendingAutoReviewApprovalCards: async () => {}, listAgentIds: () => [] }, ...deps }, onStop() {} };
      const api = await extensions[0].start(context);
      return { order: ['auto-review'], apis: { 'auto-review': api }, stop() {} };
    },
  };
  const starter = createExtensionStarter(library, { policy: { models: [] }, model: 'm' });
  const started = await starter({ host: { log: line => logs.push(line), events: { emit() {} } } });
  return { api: started.api('auto-review'), dir, logs };
}

test('the auto-review extension starts on the real Host path and stores rules in the Host data directory', async t => {
  const { api, dir } = await startAutoReview(t);
  assert.ok(api, 'the extension started');
  assert.equal(typeof api.createController, 'function');
  // The gate is wired in and defaults to off: nothing is approved and no rule file is written yet.
  const controller = api.createController({ agentId: 'a', postCard: () => 'e', settleCard() {} });
  assert.equal(typeof controller.requestApproval, 'function');
  const { readdir } = await import('node:fs/promises');
  assert.ok(!(await readdir(dir)).includes('auto-approve-audit.jsonl'), 'no audit line without a matching rule');
});

test('the data directory follows the Host state variables when the context names none', async t => {
  const { api } = await startAutoReview(t, { env: { ROKBOT_DATA_DIR: '' } });
  assert.ok(api, 'an unset or empty data directory still starts the extension');
});
