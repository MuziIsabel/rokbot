import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLocalNotesTools, LOCAL_NOTES_TOOL_NAMES } from '../runtime/local-notes-tools.mjs';
import { computeNextCronRuns, createLocalRoutineTools, LOCAL_ROUTINE_TOOL_NAMES, parseCronExpression } from '../runtime/local-routine-tools.mjs';
import { createLocalSystemTools, LOCAL_SYSTEM_TOOL_NAMES } from '../runtime/local-system-tools.mjs';

const fakeProtoLibrary = () => {
  const proto = (typeName) => class {
    constructor(init = {}) {
      Object.assign(this, init);
      this.typeName = typeName;
    }
  };
  const tf = Object.fromEntries(
    ['ToolCall', 'McpToolCall', 'McpArgs', 'McpToolResult', 'McpSuccess', 'McpToolResultContentItem', 'McpTextContent']
      .map((name) => [name, proto(name)]),
  );
  return { getToolFrameworkRecoveryBindings: () => tf };
};

async function callTool(tools, name, args = {}) {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `Missing tool ${name}`);
  const out = await tool.execute({}, null, (async function* () { yield JSON.stringify(args); })(), { toolCallId: `call-${name}` });
  const text = (out?.result?.value?.content ?? [])
    .map((item) => item?.content?.value?.text ?? '')
    .join('\n');
  return {
    isError: Boolean(out?.result?.value?.isError),
    text,
    rendered: (await tool.render({}, out))?.content?.[0]?.text ?? '',
  };
}

test('local notes tools create, read, append, list, search, and enforce path/size boundaries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-notes-test-'));
  const outsideFile = join(dir, 'secret.txt');
  writeFileSync(outsideFile, 'TOP_SECRET_VALUE', 'utf8');
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { rootDir, tools } = createLocalNotesTools({ library: fakeProtoLibrary(), dataDir });
  assert.deepEqual(tools.map((tool) => tool.name), LOCAL_NOTES_TOOL_NAMES);

  // Create note with default .md extension and tags frontmatter
  const created = await callTool(tools, 'WriteNote', {
    path: 'work/todo',
    content: '# Daily Plan\nCheck backups #ops',
    mode: 'create',
    tags: ['daily', 'ops'],
  });
  assert.equal(created.isError, false, created.text);
  assert.match(created.text, /work\/todo\.md/);

  // mode="create" fails if file already exists
  const dup = await callTool(tools, 'WriteNote', {
    path: 'work/todo.md',
    content: 'duplicate',
    mode: 'create',
  });
  assert.equal(dup.isError, true);
  assert.match(dup.text, /already exists/);

  // mode="append" appends cleanly
  const appended = await callTool(tools, 'WriteNote', {
    path: 'work/todo.md',
    content: 'Verify alerts',
    mode: 'append',
  });
  assert.equal(appended.isError, false);

  // Allow legitimate double-dot prefix filename (..notes.md)
  const doubleDot = await callTool(tools, 'WriteNote', {
    path: '..notes.md',
    content: '# Double Dot Note\nAllowed filename',
  });
  assert.equal(doubleDot.isError, false, doubleDot.text);

  // ReadNote reads content back
  const readBack = await callTool(tools, 'ReadNote', { path: 'work/todo.md' });
  assert.equal(readBack.isError, false);
  assert.match(readBack.text, /Check backups #ops/);
  assert.match(readBack.text, /Verify alerts/);
  assert.match(await readFile(join(rootDir, 'work', 'todo.md'), 'utf8'), /tags: \["daily", "ops"\]/);

  // ListNotes with tag and folder filtering
  const listed = await callTool(tools, 'ListNotes', { folder: 'work', tag: 'ops' });
  assert.equal(listed.isError, false);
  assert.match(listed.text, /work\/todo\.md/);
  assert.doesNotMatch(listed.text, /\.\.notes\.md/);

  const listAll = await callTool(tools, 'ListNotes', {});
  assert.match(listAll.text, /\.\.notes\.md/);

  // SearchNotes plain text & regex & invalid regex error
  const hit = await callTool(tools, 'SearchNotes', { query: 'Verify alerts' });
  assert.equal(hit.isError, false);
  assert.match(hit.text, /work\/todo\.md:\d+: Verify alerts/);

  const badRegex = await callTool(tools, 'SearchNotes', { query: '[unclosed', regex: true });
  assert.equal(badRegex.isError, true);
  assert.match(badRegex.text, /Invalid search regex/);

  // Security boundaries: traversal, absolute path, hidden files, bad extension, oversized, symlink escape
  for (const badPath of ['../secret.txt', '/etc/passwd', '.env.txt', 'script.sh']) {
    const res = await callTool(tools, 'WriteNote', { path: badPath, content: 'x' });
    assert.equal(res.isError, true, `Expected rejection for ${badPath}`);
  }
  const missingRead = await callTool(tools, 'ReadNote', { path: 'does-not-exist.md' });
  assert.equal(missingRead.isError, true);
  assert.match(missingRead.text, /Note not found/);

  const oversized = await callTool(tools, 'WriteNote', {
    path: 'big.md',
    content: 'a'.repeat(260 * 1024),
  });
  assert.equal(oversized.isError, true);
  assert.match(oversized.text, /262144 byte limit/);

  symlinkSync(outsideFile, join(rootDir, 'escape.md'));
  const symlinkRead = await callTool(tools, 'ReadNote', { path: 'escape.md' });
  assert.equal(symlinkRead.isError, true);
  assert.match(symlinkRead.text, /symlink/i);

  // File mode 0o600, overwrite mode, allowed extensions, dangling symlink write rejection, oversized read/append
  assert.equal(statSync(join(rootDir, 'work', 'todo.md')).mode & 0o777, 0o600);

  const overwritten = await callTool(tools, 'WriteNote', {
    path: 'work/config.json',
    content: '{"ok":true}',
    mode: 'overwrite',
  });
  assert.equal(overwritten.isError, false, overwritten.text);
  for (const extFile of ['a.txt', 'b.yaml', 'c.yml']) {
    const extRes = await callTool(tools, 'WriteNote', { path: extFile, content: 'ok' });
    assert.equal(extRes.isError, false, extRes.text);
  }

  symlinkSync(join(dir, 'nonexistent-outside.md'), join(rootDir, 'dangling.md'));
  const danglingWrite = await callTool(tools, 'WriteNote', { path: 'dangling.md', content: 'hijack' });
  assert.equal(danglingWrite.isError, true);
  assert.match(danglingWrite.text, /symlink/i);

  writeFileSync(join(rootDir, 'huge.txt'), 'b'.repeat(260 * 1024), 'utf8');
  const hugeRead = await callTool(tools, 'ReadNote', { path: 'huge.txt' });
  assert.equal(hugeRead.isError, true);
  assert.match(hugeRead.text, /262144 byte read limit/);

  const appendOver = await callTool(tools, 'WriteNote', {
    path: 'a.txt',
    content: 'c'.repeat(262144),
    mode: 'append',
  });
  assert.equal(appendOver.isError, true);
  assert.match(appendOver.text, /262144 byte limit/);

  // Valid regex search
  const regexHit = await callTool(tools, 'SearchNotes', { query: '^verify\\s+alerts$', regex: true });
  assert.equal(regexHit.isError, false, regexHit.text);
  assert.match(regexHit.text, /work\/todo\.md:\d+: Verify alerts/);

  // ListNotes 200-item cap & SearchNotes 100-item cap
  const batchDir = join(dir, 'batch-data');
  mkdirSync(batchDir, { recursive: true });
  const { rootDir: batchRoot, tools: batchTools } = createLocalNotesTools({ library: fakeProtoLibrary(), dataDir: batchDir });
  mkdirSync(batchRoot, { recursive: true });
  for (let i = 0; i < 205; i += 1) {
    writeFileSync(join(batchRoot, `note-${String(i).padStart(3, '0')}.md`), `line ${i} needle\n`, 'utf8');
  }
  const cappedList = await callTool(batchTools, 'ListNotes', { limit: 200 });
  assert.equal(cappedList.isError, false);
  assert.match(cappedList.text, /^Notes \(200\/205\):/);

  const cappedSearch = await callTool(batchTools, 'SearchNotes', { query: 'needle', limit: 100 });
  assert.equal(cappedSearch.isError, false);
  assert.match(cappedSearch.text, /^Matches \(100\):/);
});

test('local routine tools list routines, compute cron schedules, dry-run filters, and reject bad inputs', async () => {
  const runs = [
    { id: 'r1', startedAt: 1000, status: 'ok', event: 'deploy: production succeeded' },
    { id: 'r2', startedAt: 2000, status: 'filtered', event: 'heartbeat: staging noise' },
    { id: 'r3', startedAt: 3000, status: 'error', event: 'deploy: canary failed with 500' },
  ];
  const session = {
    automations: {
      list: () => [
        {
          id: 'auto-1',
          name: 'Morning Digest',
          isEnabled: true,
          trigger: { type: 'cron', schedule: '30 9 * * 1-5', timeZone: 'Asia/Shanghai' },
          lastRunAt: 1700000000000,
          nextRunAt: 1700086400000,
        },
        {
          id: 'auto-2',
          name: 'Paused Sync',
          isEnabled: false,
          trigger: { type: 'webhook' },
        },
      ],
      get: (id) => (id === 'auto-1' ? {
        id: 'auto-1',
        name: 'Morning Digest',
        isEnabled: true,
        trigger: { type: 'cron', schedule: '30 9 * * 1-5', timeZone: 'Asia/Shanghai' },
      } : null),
      readRuns: (id) => (id === 'auto-1' ? runs : []),
    },
  };

  const { tools } = createLocalRoutineTools({ library: fakeProtoLibrary(), session, defaultTimeZone: 'UTC' });
  assert.deepEqual(tools.map((tool) => tool.name), LOCAL_ROUTINE_TOOL_NAMES);

  const listAll = await callTool(tools, 'ListRoutines', {});
  assert.equal(listAll.isError, false);
  assert.match(listAll.text, /Morning Digest/);
  assert.match(listAll.text, /Paused Sync/);
  assert.match(listAll.text, /runs: 3/);

  const listEnabledOnly = await callTool(tools, 'ListRoutines', { include_disabled: false });
  assert.equal(listEnabledOnly.isError, false);
  assert.match(listEnabledOnly.text, /Morning Digest/);
  assert.doesNotMatch(listEnabledOnly.text, /Paused Sync/);

  // Direct cron parsing & timezone schedule calculation
  const parsed = parseCronExpression('*/15 8-10 * * 1-5');
  assert.ok(parsed.minutes.has(0) && parsed.minutes.has(15) && parsed.minutes.has(45));
  const nextRuns = computeNextCronRuns('0 9 * * *', {
    timeZone: 'Asia/Shanghai',
    count: 2,
    fromMs: Date.parse('2026-11-30T00:00:00.000Z'),
  });
  assert.deepEqual(nextRuns, ['2026-11-30T01:00:00.000Z', '2026-12-01T01:00:00.000Z']);

  // InspectRoutineSchedule with routine_id + filter dry-run
  const inspected = await callTool(tools, 'InspectRoutineSchedule', {
    routine_id: 'auto-1',
    count: 3,
    filter_pattern: 'deploy',
  });
  assert.equal(inspected.isError, false);
  assert.match(inspected.text, /Next 3 run\(s\)/);
  assert.match(inspected.text, /2 matched, 1 dropped/);

  // Explicit errors on invalid cron, unknown routine, bad timezone, malformed tokens, filter without routine_id
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', { cron: 'bad cron' })).isError, true);
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', { cron: '/5 * * * *' })).isError, true);
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', { cron: '-5 * * * *' })).isError, true);
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', { cron: '0 9 * * *', timezone: 'Mars/Phobos' })).isError, true);
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', { routine_id: 'missing-id' })).isError, true);
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', {})).isError, true);
  assert.equal((await callTool(tools, 'InspectRoutineSchedule', { cron: '0 9 * * *', filter_pattern: 'x' })).isError, true);

  // Cron-only preview + regex filter dry-run + invalid filter regex error
  const cronOnly = await callTool(tools, 'InspectRoutineSchedule', { cron: '0 9 * * *', timezone: 'UTC', count: 2 });
  assert.equal(cronOnly.isError, false);
  assert.match(cronOnly.text, /Next 2 run\(s\)/);

  const regexFilter = await callTool(tools, 'InspectRoutineSchedule', {
    routine_id: 'auto-1',
    filter_pattern: 'failed with \\d+',
    filter_regex: true,
  });
  assert.equal(regexFilter.isError, false, regexFilter.text);
  assert.match(regexFilter.text, /1 matched, 2 dropped/);

  const badFilterRegex = await callTool(tools, 'InspectRoutineSchedule', {
    routine_id: 'auto-1',
    filter_pattern: '[bad',
    filter_regex: true,
  });
  assert.equal(badFilterRegex.isError, true);
  assert.match(badFilterRegex.text, /Invalid filter regex/);

  // Unavailable automations store errors explicitly
  const unavailableTools = createLocalRoutineTools({ library: fakeProtoLibrary(), session: {} }).tools;
  const noStore = await callTool(unavailableTools, 'ListRoutines', {});
  assert.equal(noStore.isError, true);
  assert.match(noStore.text, /unavailable/i);
});

test('HostSystemInfo returns redacted runtime, storage, and capabilities without leaking secrets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-sysinfo-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', 'a.md'), '# Hello', 'utf8');

  process.env.ROKBOT_TEST_SECRET_DO_NOT_LEAK = 'super-secret-token-xyz';
  t.after(() => { delete process.env.ROKBOT_TEST_SECRET_DO_NOT_LEAK; });

  const { tools } = createLocalSystemTools({
    library: fakeProtoLibrary(),
    dataDir: dir,
    session: { automations: { list: () => [{ id: '1' }] } },
    tm: { roster: { listAgentsSync: () => [{ id: 'bot-1', isGroup: false }, { id: 'grp-1', isGroup: true }] } },
    mcpExt: { management: { listServers: async () => [{ name: 'mcp-git', status: 'connected', toolCount: 5 }] } },
  });
  assert.deepEqual(tools.map((tool) => tool.name), LOCAL_SYSTEM_TOOL_NAMES);

  const res = await callTool(tools, 'HostSystemInfo', { section: 'all' });
  assert.equal(res.isError, false);
  assert.match(res.text, /Runtime:/);
  assert.match(res.text, /Storage:/);
  assert.match(res.text, /1 note\(s\)/);
  assert.match(res.text, /Bots: 1 \| Groups: 1 \| Bot routines: 1/);
  assert.match(res.text, /mcp-git \[connected, 5 tools\]/);
  assert.equal(res.text.includes('super-secret-token-xyz'), false);
  assert.equal(res.text.includes('ROKBOT_TEST_SECRET_DO_NOT_LEAK'), false);
  assert.equal(res.text.includes(dir), false);

  for (const sec of ['runtime', 'storage', 'capabilities']) {
    const sub = await callTool(tools, 'HostSystemInfo', { section: sec });
    assert.equal(sub.isError, false, sub.text);
    assert.equal(sub.text.includes(dir), false);
  }

  const badSection = await callTool(tools, 'HostSystemInfo', { section: 'env' });
  assert.equal(badSection.isError, true);
});
