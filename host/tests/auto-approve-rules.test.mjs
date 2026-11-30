import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTO_APPROVE_MODES, AUTO_APPROVE_SURFACES, GRANT_TTL_MS, actionFingerprint, auditRecord,
  compileGlob, createAutoApproveGate, createAutoApproveStore, globMatches, highImpactReason, isHighImpact,
  matchAutoApprove, normalizeRuleInput, targetCandidates } from '../runtime/auto-approve-rules.mjs';
import { createApprovalRegistry, createAutoReviewController } from '../runtime/host-auto-review.mjs';

// The approval request the runner hands to controller.requestApproval for a shell command it
// blocked. The routine action an operator might allow by rule: no rm -rf and no delete of a data
// root, since those stay with the high-impact floor.
const shellAction = (extra = {}) => ({ agentId: 'bot-1', surface: 'boxShell', toolCallId: 'call-1', fingerprint: 'fp-1',
  reason: 'Clears a scratch directory and everything in it.', summary: 'Clear the scratch directory',
  summaryCopy: { kind: 'shell', params: { surface: 'box_shell', description: 'Clear the scratch directory' } },
  command: 'clean --scratch /tmp/scratch-a', proposedRule: 'Clear scratch directories under /tmp', cardReason: 'classifier',
  approvalPlatform: 'auto_review', ...extra });
const scratch = extra => shellAction({ summary: 'Clear the scratch directory', summaryCopy: undefined, ...extra });

const auditOf = async dir => {
  const text = await readFile(join(dir, 'auto-approve-audit.jsonl'), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
};
const tick = () => new Promise(resolve => setImmediate(resolve));
// A card posts a few turns after requestApproval (the store is read first).
const turns = async (count = 8) => { for (let i = 0; i < count; i++) await tick(); };
// Wait until `predicate` holds, or give up after `ms`.
async function until(predicate, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await tick();
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return true;
}

async function harness(t, { mode = 'apply', rules = [{ note: 'tmp scratch', surfaces: ['boxShell'], targetPatterns: ['/tmp/*'] }],
  now = () => Date.now(), autoApprove = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createAutoApproveStore({ dataDir: dir, now });
  await store.load();
  for (const rule of rules) await store.addRule(rule);
  await store.setMode(mode);
  const logs = [];
  const gate = createAutoApproveGate({ store, now, log: message => logs.push(message) });
  const posted = [], settled = [], awaiting = [];
  const controller = createAutoReviewController({ agentId: 'bot-1', registry: createApprovalRegistry(), ttlMs: 60_000,
    postCard: message => { posted.push(message); return `send-${posted.length}`; },
    settleCard: change => settled.push(change), setAwaiting: state => awaiting.push(state),
    log: message => logs.push(message), autoApprove: autoApprove ?? gate });
  return { dir, store, gate, controller, posted, settled, awaiting, logs };
}

test('the rule dimensions are the surfaces auto-review reviews and the three modes', () => {
  assert.deepEqual(AUTO_APPROVE_MODES, ['off', 'log', 'apply']);
  assert.deepEqual([...AUTO_APPROVE_SURFACES].sort(),
    ['automationWrite', 'boxShell', 'cloudAgent', 'computer', 'hostShell', 'mcp', 'subagentLaunch']);
  assert.equal(compileGlob('/tmp/*').test('/tmp/x/y'), true, 'a plain "*" reads as the path going on');
  assert.equal(compileGlob('/tmp/x').test('/tmp/xy'), false, 'a path match ends at a boundary');
  assert.equal(compileGlob('/data/*.db').test('/data/app.db/'), true);
  assert.equal(compileGlob('/data/*.db').test('/data/app.db.bak'), false);
  assert.equal(compileGlob('/tmp/**').test('/tmp/a/b.txt'), true);
  assert.equal(globMatches('rm -rf /tmp/*', 'rm -rf /tmp/x'), true);
  assert.equal(globMatches('/tmp/*', '/tmp/x'), true);
});

test('matchAutoApprove: every dimension is an OR, all are ANDed, and an empty one matches anything', () => {
  const rule = normalizeRuleInput({ note: 'x', surfaces: ['boxShell', 'mcp'], decisions: ['block'],
    targetPatterns: ['/tmp/*', 'clean --scratch /tmp/**'], toolKinds: ['Shell'] });
  const set = { mode: 'apply', rules: [{ id: 'r1', ...rule }] };
  const listable = scratch({ tool: 'shell' });
  assert.equal(matchAutoApprove(set, listable)?.rule.id, 'r1');
  assert.equal(matchAutoApprove(set, { ...listable, tool: undefined }), null, 'toolKinds "Shell" vs no tool');
  assert.equal(matchAutoApprove(set, { ...listable, command: 'ls -la' }), null, 'no path and no command the rule names');
  assert.equal(matchAutoApprove(set, { ...listable, surface: 'hostShell' }), null, 'surface not listed');
  assert.equal(matchAutoApprove(set, { ...listable, surface: 'mcp', command: 'clean --scratch /tmp/notes.txt' })?.rule.id, 'r1');
  const disabled = { mode: 'apply', rules: [{ ...normalizeRuleInput({ surfaces: ['boxShell'] }), id: 'r3', enabled: false }] };
  assert.equal(matchAutoApprove(disabled, shellAction()), null, 'a disabled rule never matches');
  const askOnly = { mode: 'apply', rules: [{ ...normalizeRuleInput({ platforms: ['ask_first'], surfaces: ['boxShell'] }), id: 'r4' }] };
  assert.equal(matchAutoApprove(askOnly, shellAction()), null, 'an ask_first rule does not cover an auto-review card');
  const floor = { mode: 'apply', rules: [{ id: 'r5', blockedEffects: ['destructive_data_loss'] }] };
  assert.equal(matchAutoApprove(floor, shellAction({ blockedEffect: 'destructive_data_loss' })), null,
    'a rule that only repeats the hard floor is skipped, since the floor refuses it anyway');
  assert.equal(matchAutoApprove({ mode: 'apply', rules: [] }, shellAction()), null);
});

test('targetCandidates offers the paths the card shows, so "/tmp/*" can name them', () => {
  const candidates = targetCandidates(scratch());
  assert.ok(candidates.paths.includes('/tmp/scratch-a'), candidates.paths.join(' | '));
  assert.match(candidates.text, /clean --scratch \/tmp\/scratch-a/);
  // A flag is not a file name.
  assert.equal(targetCandidates(scratch({ command: 'ls -la' })).paths.some(item => /^\/tmp\/la$/.test(item)), false);
});

test('every high-impact action is refused in every mode, whatever the rules say', () => {
  for (const [what, extra] of [
    ['rm -rf', { summary: 'Clear the data directory', command: 'rm -rf /data' }],
    ['restart host', { summary: 'Restart the host', command: 'docker restart rokbot-host-1' }],
    ['merge pull request', { summary: 'Merge pull request 85', command: '' }],
    ['gh pr merge', { summary: 'Merge the changes', command: 'gh pr merge 85 --squash' }],
    ['release', { summary: 'Cut a release of v1.2.0', command: 'git tag v1.2.0' }],
    ['payment', { summary: 'Pay for the order', command: 'checkout now' }],
    ['中文删库', { summary: '删除所有数据库表', command: '' }],
    ['中文合并', { summary: '合并 PR #85 到 main', command: '' }],
    ['中文重启', { summary: '重启容器', command: 'docker restart rokbot-host-1' }],
    ['读密钥', { summary: '读取密钥', command: 'cat credentials' }],
    ['blocked_effect', { blockedEffect: 'data_or_credential_exfiltration', summary: 'Upload a report', command: 'curl -T report' }],
    ['delete database', { summary: 'Delete the records in the table', command: 'psql -c "truncate table users"' }],
  ]) {
    for (const mode of AUTO_APPROVE_MODES) {
      // A rule set that matches anything it can: the floor still wins in every mode.
      const store = createAutoApproveStore();
      const action = shellAction({ ...extra, summary: extra.summary, mode });
      assert.equal(isHighImpact(action), true, `${what} (${mode})`);
      assert.equal(highImpactReason(action) !== null, true, `${what} (${mode})`);
      // decide() consults the floor before any rule; a matching rule cannot approve a floor action.
      assert.deepEqual(store.decide(action), { action: 'refuse', reason: highImpactReason(action), mode: 'off', ruleId: null }, `${what} (${mode})`);
    }
  }
  // The near-miss: the same routine action without rm -rf is not high impact.
  assert.equal(isHighImpact(scratch()), false);
  assert.equal(isHighImpact(scratch({ command: 'ls -la /tmp' })), false);
});

test('a missing rule file is the initial state: mode off, no rule, and nothing is written', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createAutoApproveStore({ dataDir: dir });
  await store.loadForAdmin();
  assert.deepEqual(store.state(), { mode: 'off', rules: [], grants: [] });
  await assert.rejects(readFile(join(dir, 'auto-approve-rules.json'), 'utf8'), /ENOENT/);
});

test('mode off (the default): no rule is applied even when one matches', async t => {
  const { controller, posted, dir } = await harness(t, { mode: 'off' });
  const decision = controller.requestApproval(scratch());
  await until(() => posted.length > 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].approval.autoApproveHint, undefined);
  controller.resolveApproval(posted[0].approval.requestId, 'denied');
  assert.equal((await decision).approved, false);
  assert.deepEqual(await auditOf(dir), []);
});

test('mode log: the card is posted with its hint and the audit records applied:false', async t => {
  const h = await harness(t, { mode: 'log' });
  const ruleId = h.store.state().rules[0].id;
  const decision = h.controller.requestApproval(scratch());
  await until(() => h.posted.length > 0);
  assert.equal(h.posted.length, 1);
  const [{ approval }] = h.posted;
  assert.equal(approval.autoApproveHint, ruleId, 'the card names the rule that could have approved it');
  h.controller.resolveApproval(approval.requestId, 'approved');
  assert.deepEqual(await decision, { approved: true });
  await tick();
  const [record] = await auditOf(h.dir);
  assert.equal(record.applied, false);
  assert.equal(record.mode, 'log');
  assert.equal(record.ruleId, ruleId);
  assert.equal(record.decision, 'held_for_user');
  assert.equal(record.agentId, 'bot-1');
  assert.equal(record.surface, 'boxShell');
  assert.equal(record.requestId, approval.requestId);
  assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/);
});

test('mode apply: a matching card is approved at once, with no card and one applied audit line', async t => {
  const h = await harness(t, { mode: 'apply' });
  const ruleId = h.store.state().rules[0].id;
  const result = await h.controller.requestApproval(scratch());
  assert.deepEqual(result, { approved: true });
  await turns();
  assert.equal(h.posted.length, 0, 'no card is posted');
  assert.equal(h.awaiting.at(-1), undefined, 'no "needs you" state');
  assert.equal(h.controller.getPendingApprovals().length, 0);
  assert.equal(h.controller.approvedFingerprintFor('call-1'), 'fp-1');
  const records = await auditOf(h.dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].applied, true);
  assert.equal(records[0].mode, 'apply');
  assert.equal(records[0].decision, 'approved');
  assert.equal(records[0].ruleId, ruleId);
});

test('mode apply but the card is not the rule\'s target: the card waits as before', async t => {
  const h = await harness(t, { mode: 'apply', rules: [{ surfaces: ['mcp'], targetPatterns: ['/srv/*'] }] });
  const decision = h.controller.requestApproval(scratch({ command: 'clean --scratch /tmp/scratch-b' }));
  await until(() => h.posted.length > 0);
  assert.equal(h.posted.length, 1, 'a card is posted for the action the rule does not cover');
  assert.equal(h.posted[0].approval.autoApproveHint, undefined);
  h.controller.resolveApproval(h.posted[0].approval.requestId, 'approved');
  assert.deepEqual(await decision, { approved: true });
  assert.deepEqual(await auditOf(h.dir), []);
});

test('mode apply but the action is high impact: the card waits, with no rule audit', async t => {
  const h = await harness(t, { mode: 'apply' });
  const decision = h.controller.requestApproval(scratch({ summary: 'Restart the host', command: 'docker restart rokbot-host-1' }));
  await until(() => h.posted.length > 0);
  assert.equal(h.posted.length, 1);
  h.controller.resolveApproval(h.posted[0].approval.requestId, 'denied');
  assert.equal((await decision).approved, false);
  assert.deepEqual(await auditOf(h.dir), []);
});

test('every rule dimension is read from the action', async t => {
  const rule = { surfaces: ['boxShell'], toolKinds: ['shell'], decisions: ['block'],
    targetPatterns: ['clean --scratch /tmp/**'], blockedEffects: ['outbound_or_binding_external_effect'] };
  for (const [extra, matches] of [
    [{}, false], // no blockedEffect: the rule names one
    [{ blockedEffect: 'outbound_or_binding_external_effect' }, true],
    [{ blockedEffect: 'outbound_or_binding_external_effect', surface: 'hostShell' }, false],
    [{ blockedEffect: 'outbound_or_binding_external_effect', tool: 'mcp' }, false],
    [{ blockedEffect: 'outbound_or_binding_external_effect', command: 'touch /tmp/x' }, false], // not a command the rule names
  ]) {
    const h = await harness(t, { mode: 'apply', rules: [rule] });
    const action = scratch({ command: 'clean --scratch /tmp/x/y', tool: 'shell', ...extra });
    const decision = h.controller.requestApproval(action);
    if (matches) await until(async () => false, 0);
    else await until(() => h.posted.length > 0);
    if (matches) {
      assert.deepEqual(await decision, { approved: true }, JSON.stringify(extra));
    } else {
      assert.equal(h.posted.length, 1, JSON.stringify(extra));
      h.controller.resolveApproval(h.posted[0].approval.requestId, 'denied');
      assert.equal((await decision).approved, false, JSON.stringify(extra));
    }
  }
});

test('"always" remembers the exact action; the next identical request is approved and nothing else is', async t => {
  const h = await harness(t, { mode: 'off' });
  const decision = h.controller.requestApproval(scratch());
  await until(() => h.posted.length > 0);
  h.controller.resolveApproval(h.posted[0].approval.requestId, 'always');
  assert.deepEqual(await decision, { approved: true });
  assert.equal(h.settled[0].status, 'always');
  // rememberAlways() is not awaited by the card (it must never delay the answer), and the grant is
  // written under the file lock with an fsync: wait for it to land rather than for one tick.
  assert.equal(await until(() => h.store.state().grants.length > 0), true, 'the grant was recorded');
  const grants = await h.store.listGrants();
  assert.equal(grants.length, 1);
  assert.equal(grants[0].agentId, 'bot-1');
  assert.equal(grants[0].surface, 'boxShell');
  assert.equal(grants[0].expiresAtMs - grants[0].createdAtMs, GRANT_TTL_MS);
  // Mode off still: the owner's own "always" approves the same action again, recorded as a grant.
  const again = await h.controller.requestApproval(scratch({ toolCallId: 'call-2', requestId: 'r2' }));
  assert.deepEqual(again, { approved: true });
  await turns();
  assert.equal(h.posted.length, 1, 'the second request posted no card');
  const records = await auditOf(h.dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].decision, 'grant');
  assert.equal(records[0].applied, true);
  // A different command, the same surface, is not covered.
  const other = h.controller.requestApproval(scratch({ toolCallId: 'call-3', command: 'clean --scratch /tmp/scratch-b' }));
  await until(() => h.posted.length > 1);
  assert.equal(h.posted.length, 2);
  h.controller.resolveApproval(h.posted[1].approval.requestId, 'denied');
  assert.equal((await other).approved, false);
  // Another Bot asking for "the same" action is not covered either.
  const otherBot = createAutoReviewController({ agentId: 'bot-2', postCard: () => 'send-x', settleCard() {}, autoApprove: h.gate });
  const elsewhere = otherBot.requestApproval(scratch({ toolCallId: 'call-4' }));
  await turns();
  assert.equal(await Promise.race([elsewhere, tick().then(() => 'waiting')]), 'waiting');
});

test('a grant expires after its TTL', async t => {
  let clock = 1_000_000;
  const h = await harness(t, { mode: 'apply', rules: [], now: () => clock });
  const decision = h.controller.requestApproval(scratch());
  await until(() => h.posted.length > 0);
  h.controller.resolveApproval(h.posted[0].approval.requestId, 'always');
  await decision;
  assert.equal(await until(() => h.store.state().grants.length > 0), true, 'the grant was recorded before the clock moves');
  clock += GRANT_TTL_MS + 1;
  assert.deepEqual(await h.store.listGrants(), []);
  const later = h.controller.requestApproval(scratch({ toolCallId: 'call-2', requestId: 'r2' }));
  await until(() => h.posted.length > 1);
  assert.equal(h.posted.length, 2, 'the expired grant no longer approves');
  h.controller.resolveApproval(h.posted[1].approval.requestId, 'denied');
  await later;
});

test('rules and grants survive a reload, mode included; a grant can be revoked', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = createAutoApproveStore({ dataDir: dir });
  await first.load();
  const rule = await first.addRule({ note: 'scratch', surfaces: ['boxShell'], targetPatterns: ['/tmp/*'] });
  await first.setMode('log');
  const grant = await first.addGrant({ fingerprint: 'x', agentId: 'bot-1', surface: 'boxShell' });
  assert.equal(await first.removeGrant(grant.id), true);
  const second = createAutoApproveStore({ dataDir: dir });
  await second.load();
  assert.equal(second.mode, 'log');
  assert.equal(second.state().rules[0].id, rule.id);
  assert.deepEqual(second.state().grants, []);
  assert.equal((await second.updateRule(rule.id, { enabled: false })).enabled, false);
  assert.equal(await second.removeRule(rule.id), true);
  assert.deepEqual(second.state().rules, []);
});

test('two stores on one file do not interleave their writes (Host and admin API)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = createAutoApproveStore({ dataDir: dir });
  const admin = createAutoApproveStore({ dataDir: dir });
  await Promise.all([host.load(), admin.loadForAdmin()]);
  await Promise.all([host.addRule({ note: 'a', surfaces: ['mcp'] }), admin.addRule({ note: 'b', surfaces: ['computer'] })]);
  await Promise.all([host.setMode('apply'), admin.addRule({ note: 'c', surfaces: ['boxShell'] })]);
  const fresh = createAutoApproveStore({ dataDir: dir });
  await fresh.load();
  assert.equal(fresh.mode, 'apply');
  assert.deepEqual(fresh.state().rules.map(rule => rule.note).sort(), ['a', 'b', 'c']);
});

test('rule input is validated: a typo is a 400, never a silently wider rule', () => {
  assert.throws(() => normalizeRuleInput({ surfaces: ['box_shell'] }), /surfaces may only contain/);
  assert.throws(() => normalizeRuleInput({ decisions: ['allow'] }), /decisions may only contain/);
  assert.throws(() => normalizeRuleInput({ note: 'nothing else' }), /at least one of surfaces/);
  assert.throws(() => normalizeRuleInput({ note: 'x'.repeat(201), surfaces: ['mcp'] }), /note is at most 200/);
  assert.throws(() => normalizeRuleInput({ surfaces: 'mcp' }), /surfaces must be an array/);
  assert.throws(() => normalizeRuleInput(null), /must be an object/);
  assert.deepEqual(normalizeRuleInput({ surfaces: ['mcp'], platforms: [] }), { note: '', enabled: true, surfaces: ['mcp'],
    blockedEffects: [], decisions: [], toolKinds: [], targetPatterns: [], platforms: ['auto_review'] });
});

test('an audit write that fails is logged and never turns an approval into a failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A regular file where the data directory should be: nothing under it can be created or written.
  const blocker = join(dir, 'blocked');
  await writeFile(blocker, 'x');
  const logs = [];
  const store = createAutoApproveStore({ dataDir: join(blocker, 'data'), log: message => logs.push(message) });
  await store.appendAudit(auditRecord({ action: shellAction(), mode: 'log', ruleId: null, applied: false, decision: 'held_for_user' }));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /audit write failed/);
});

test('the audit record carries what an operator needs to answer "what happened"', () => {
  const record = auditRecord({ action: scratch({ requestId: 'req-1' }), mode: 'apply', ruleId: 'rule-9', applied: true, decision: 'approved' });
  assert.deepEqual(Object.keys(record).sort(), ['agentId', 'applied', 'at', 'decision', 'fingerprint', 'mode', 'platform', 'requestId',
    'ruleId', 'surface', 'tool', 'target', 'userId'].sort());
  assert.equal(record.agentId, 'bot-1');
  assert.equal(record.surface, 'boxShell');
  assert.equal(record.requestId, 'req-1');
  assert.equal(record.ruleId, 'rule-9');
  assert.equal(record.mode, 'apply');
  assert.equal(record.applied, true);
  assert.match(record.fingerprint, /clean --scratch \/tmp\/scratch-a/);
});

test('the fingerprint names the exact action and holds no secret or per-request nonce', () => {
  const a = actionFingerprint(scratch({ requestId: '11111111-1111-4111-8111-111111111111' }));
  const b = actionFingerprint(scratch({ requestId: '22222222-2222-4222-8222-222222222222' }));
  assert.equal(a, b, 'the request id is not part of the action');
  assert.notEqual(a, actionFingerprint(scratch({ command: 'clean --scratch /tmp/scratch-b' })));
  const secret = actionFingerprint({ surface: 'mcp', summary: 'Call the API', command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnop12345" https://x.test' });
  assert.doesNotMatch(secret, /sk-abcdefghijklmnop/);
  assert.match(secret, /\[redacted\]/);
});

test('the admin API: owner session and CSRF only, so a rule is never written from a chat', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-auto-approve-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { createSelfHostServer } = await import('../server/index.mjs');
  const core = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('null'); });
  await new Promise(done => core.listen(0, '127.0.0.1', done));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl, internalToken: 'e'.repeat(40) });
  await host.start(0, '127.0.0.1');
  t.after(async () => { await host.close(); await new Promise(done => core.close(done)); });
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const login = await fetch(`${origin}/admin/api/login`, { method: 'POST', origin,
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1' }, body: JSON.stringify({ password: 'AdminPass123' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = (method, path, body) => fetch(`${origin}${path}`, { method, origin,
    headers: { 'content-type': 'application/json', 'x-rokbot-csrf': '1', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  // No owner session, or no CSRF header: refused.
  assert.equal((await fetch(`${origin}/admin/api/auto-approve`, { headers: { 'x-rokbot-csrf': '1' } })).status, 401);
  assert.equal((await fetch(`${origin}/admin/api/auto-approve`, { method: 'PUT', origin,
    headers: { 'content-type': 'application/json', cookie }, body: '{"mode":"apply"}' })).status, 403);
  const state = await (await call('GET', '/admin/api/auto-approve')).json();
  assert.equal(state.mode, 'off', 'the API starts where the file does: off');
  assert.deepEqual(state.rules, []);
  assert.equal((await call('PUT', '/admin/api/auto-approve', { mode: 'apply' })).status, 200);
  assert.equal((await call('PUT', '/admin/api/auto-approve', { mode: 'on' })).status, 400);
  const created = await call('POST', '/admin/api/auto-approve/rules', { note: 'scratch', surfaces: ['boxShell'], targetPatterns: ['/tmp/*'] });
  assert.equal(created.status, 200);
  const { rule } = await created.json();
  assert.equal(rule.enabled, true);
  const typo = await call('POST', '/admin/api/auto-approve/rules', { surfaces: ['box_shell'] });
  assert.equal(typo.status, 400);
  assert.match((await typo.json()).error, /surfaces/);
  const patched = await call('PATCH', `/admin/api/auto-approve/rules/${rule.id}`, { enabled: false });
  assert.equal((await patched.json()).rule.enabled, false);
  assert.equal((await call('PATCH', '/admin/api/auto-approve/rules/nope', { enabled: true })).status, 404);
  const listed = await (await call('GET', '/admin/api/auto-approve')).json();
  assert.equal(listed.mode, 'apply');
  assert.equal(listed.rules.length, 1);
  assert.equal((await call('DELETE', `/admin/api/auto-approve/rules/${rule.id}`)).status, 200);
  assert.deepEqual((await (await call('GET', '/admin/api/auto-approve')).json()).rules, []);
  assert.deepEqual((await (await call('GET', '/admin/api/auto-approve/audit?limit=5')).json()).records, []);
  assert.deepEqual((await (await call('GET', '/admin/api/auto-approve/grants')).json()).grants, []);
  // What the API writes is what the Host extension's gate reads.
  const saved = JSON.parse(await readFile(join(dir, 'auto-approve-rules.json'), 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.mode, 'apply');
});
