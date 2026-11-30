// The recovered Host library is rebuilt from whatever Box baseline the recipe pins, so
// host/runtime/reliability/prepare.mjs must patch it by semantics. The 7891cb0 baseline added
// `boxLosses` bookkeeping inside BoxSecretsApplier.runApplyLoop; the previous exact-text anchors
// stopped matching and the Host crash-looped at boot instead of starting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

import { patchBoxSecretsApplyLoop } from '../runtime/reliability/prepare.mjs';

const FIXTURE = resolve(import.meta.dirname, 'fixtures/box-secrets-apply-loop-7891cb0.cjs');

function applyLoopBody(source) {
  const start = source.indexOf('  async runApplyLoop(ctx) {');
  assert.notEqual(start, -1, 'runApplyLoop missing');
  const end = source.indexOf('  async waitForGeneration', start);
  assert.notEqual(end, -1, 'runApplyLoop end marker missing');
  return source.slice(start, end);
}

test('patches the 7891cb0 BoxSecretsApplier.runApplyLoop without exact-text anchors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'box-reliability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const library = join(dir, 'host-library-reliable.cjs');
  await writeFile(library, await readFile(FIXTURE));

  const result = await patchBoxSecretsApplyLoop(library);
  assert.equal(result.status, 'patched');

  const source = await readFile(library, 'utf8');
  const body = applyLoopBody(source);
  // The reapply handshake landed.
  assert.match(body, /this\.needsReapply = true;\n      return;/);
  assert.match(body, /this\.appliedGeneration < this\.desiredGeneration \|\| this\.needsReapply/);
  assert.match(body, /void this\.runApplyLoop\(ctx\);/);
  // The baseline-specific failure handling and the next method stayed intact.
  assert.match(body, /BoxEnvironmentSyncUnsupportedError/);
  assert.match(body, /retry\.dispose\(\);/, 'retry cleanup core dropped');
  assert.match(body, /this\.isApplying = false;/);
  assert.match(source, /\n  async waitForGeneration\(key, signal\) \{/, 'following method corrupted');
  assert.equal((source.match(/async runApplyLoop\(ctx\) \{/g) ?? []).length, 1);
});

test('patching is idempotent for the 7891cb0 baseline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'box-reliability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const library = join(dir, 'host-library-reliable.cjs');
  await writeFile(library, await readFile(FIXTURE));

  await patchBoxSecretsApplyLoop(library);
  const once = await readFile(library, 'utf8');
  const second = await patchBoxSecretsApplyLoop(library);
  assert.equal(second.status, 'already-patched');
  assert.equal(await readFile(library, 'utf8'), once);
});

test('fails loudly when the library has no patchable apply loop', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'box-reliability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const library = join(dir, 'host-library-reliable.cjs');
  await writeFile(library, 'class BoxSecretsApplier {\n  async somethingElse() {}\n}\n');
  await assert.rejects(() => patchBoxSecretsApplyLoop(library), /Could not patch BoxSecretsApplier\.runApplyLoop/);
  assert.ok(existsSync(library));
  assert.match(await readFile(library, 'utf8'), /somethingElse/);
});
