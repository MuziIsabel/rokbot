import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { patchHermesBundleSafely, synthesizeHermesBytecode } from '../patchers/hermes.mjs';
import {
  applyConnectionEntry, applyHomeBarBell, applyListSortEdits, applyRoutineWebhook, applySettingsMenu, applySettingsRebrand, listSortEdits,
  rebrandPinnedHermesResources,
} from '../patchers/hermes-settings.mjs';
import { entryBytes, readZip } from '../patchers/signing.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function resolveXapk(filename = 'grok-bot-1.26.0.xapk', envVar = 'ROKBOT_ANDROID_TEST_XAPK') {
  if (process.env[envVar] !== undefined) {
    const p = process.env[envVar].trim();
    return p && fs.existsSync(p) ? p : null;
  }
  return [
    path.join(PROJECT_ROOT, 'inputs/android', filename),
    path.resolve(PROJECT_ROOT, '../rokbot/inputs/android', filename),
    path.join('/Volumes/ORICO/grokbot/inputs/android', filename),
  ].find(p => fs.existsSync(p)) || null;
}

const XAPK = resolveXapk('grok-bot-1.26.0.xapk', 'ROKBOT_ANDROID_TEST_XAPK');
const XAPK_127 = resolveXapk('grok-bot-1.27.0.xapk', 'ROKBOT_ANDROID_TEST_XAPK_127');

function loadOfficialBundle(xapkPath = XAPK) {
  const xapk = readZip(fs.readFileSync(xapkPath));
  const base = readZip(entryBytes(xapk.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
  return entryBytes(base.entries.find(e => e.name === 'assets/index.android.bundle'));
}

function diffRanges(a, b) {
  assert.equal(a.length, b.length);
  const ranges = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const last = ranges[ranges.length - 1];
    if (last && last[1] >= i - 4) last[1] = i;
    else ranges.push([i, i]);
  }
  return ranges.map(([s, e]) => [s, e - s + 1]);
}

const footerOk = buf =>
  buf.subarray(buf.length - 20).equals(crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest());

test('Settings rebrand: non-HBC input is returned untouched (fail closed)', () => {
  const junk = Buffer.alloc(4096, 0x11);
  const res = applySettingsRebrand(junk);
  assert.equal(res.applied, false);
  assert.equal(res.buffer, junk);
  const pinned = { unpairedHbc: junk, gatewayTemplateHbc: junk, gatewayTemplateJson: Buffer.from('{}'), gatewayMeta: {} };
  const out = rebrandPinnedHermesResources(pinned);
  assert.equal(out.settingsRebrand.applied, false);
  assert.equal(out.unpairedHbc, junk);
  assert.equal(out.gatewayTemplateHbc, junk);
});

test(
  'Settings rebrand: real 1.26.0 bundle drops links/feedback, renames About title to rokbot, keeps layout',
  { skip: !XAPK && 'Official grok-bot-1.26.0.xapk not found; set ROKBOT_ANDROID_TEST_XAPK' },
  () => {
    const orig = loadOfficialBundle();
    const plain = patchHermesBundleSafely(orig, { rebrandSettings: false });
    const unpaired = patchHermesBundleSafely(orig);
    assert.equal(plain.mode, 'bytepatch-unpaired');
    assert.equal(unpaired.mode, 'bytepatch-unpaired');
    assert.equal(unpaired.settingsRebrand.applied, true, unpaired.settingsRebrand.reason);
    assert.equal(unpaired.settingsRebrand.edits.length, 5);
    assert.ok(footerOk(unpaired.buffer));

    // The rebrand alone: only the five in-place edits + footer SHA-1 differ from the plain recipe output.
    const rebrandOnly = applySettingsRebrand(plain.buffer);
    assert.equal(rebrandOnly.applied, true, rebrandOnly.reason);
    // rokbot.3: the shipped unpaired bundle is the rebrand + the Connection & Diagnostics row.
    const withConnection = applyConnectionEntry(rebrandOnly.buffer);
    assert.equal(withConnection.applied, true, withConnection.reason);
    // rokbot.5: + the rokbot section (settings-menu.test.mjs).
    const withMenu = applySettingsMenu(withConnection.buffer);
    assert.equal(withMenu.applied, true, withMenu.reason);
    assert.ok(unpaired.buffer.equals(withMenu.buffer), 'unpaired = rebrand + connection entry + rokbot section (no header bell)');
    assert.equal(unpaired.settingsRebrand.connectionEntry.applied, true);
    assert.equal(unpaired.settingsRebrand.settingsMenu.applied, true);
    const footer = unpaired.buffer.length - 20;
    assert.deepEqual(diffRanges(plain.buffer, rebrandOnly.buffer), [
      [1556812, 3], // string table entry '6YgCQb' -> "rokbot" bytes
      [21090221, 1], // AboutBlock title literal tag: ShortString x4 -> ShortString x3
      [21090228, 5], // ... + LongString(6YgCQb) for children
      [30976710, 8], // SettingsSheet +2993: LoadConstNull r10; JmpLong +694; AsyncBreakCheck
      [30977443, 1], // SettingsSheet +3724: JmpTrue r32 -> r31
      [30981672, 1], // AboutBlock +1194: JStrictEqual r43, r43
      [footer, 20],
    ]);
    assert.deepEqual([...unpaired.buffer.subarray(30976710, 30976718)], [0x94, 0x0a, 0xaf, 0xb6, 0x02, 0x00, 0x00, 0x7e]);
    assert.deepEqual([...rebrandOnly.buffer.subarray(30977441, 30977444)], [0xb0, 0x5f, 0x1f]);
    // applyConnectionEntry builds that group again (JmpTrue on r19, null) for "Connection & Diagnostics".
    assert.deepEqual([...unpaired.buffer.subarray(30977441, 30977444)], [0xb0, 0x5f, 0x13]);
    assert.deepEqual([...unpaired.buffer.subarray(30981669, 30981673)], [0xd3, 0x47, 0x2b, 0x2b]);

    // The donor string now reads "rokbot" (6 latin1 bytes inside "grokbot://mcp/oauth/callback").
    const word = unpaired.buffer.readUInt32LE(1556812 - (1556812 % 4));
    assert.equal(word & 1, 0);
    assert.equal(word >>> 24, 6);

    // Re-applying is rejected because the anchors no longer match.
    assert.equal(applySettingsRebrand(unpaired.buffer).applied, false);
    assert.equal(applyConnectionEntry(unpaired.buffer).applied, false);

    // Paired mode: the template carries the same edits and the JSON pin follows the patched template.
    const paired = patchHermesBundleSafely(orig, { host: 'http://127.0.0.1:18080', token: 'tok-abc' });
    assert.equal(paired.mode, 'bytepatch-hbc-synthesized');
    assert.equal(paired.settingsRebrand.applied, true);
    const meta = JSON.parse(paired.gatewayTemplateJson.toString('utf8'));
    assert.equal(meta.templateSha256, crypto.createHash('sha256').update(paired.gatewayTemplateHbc).digest('hex'));
    assert.notEqual(meta.templateSha256, JSON.parse(plain.gatewayTemplateJson.toString('utf8')).templateSha256);
    assert.equal(meta.bodyOffset, 38303476);
    assert.equal(meta.bodyLengthOffset, 38330520);
    assert.ok(footerOk(paired.gatewayTemplateHbc));
    assert.ok(footerOk(paired.buffer));
    for (const buf of [paired.buffer, paired.gatewayTemplateHbc]) {
      assert.deepEqual([...buf.subarray(30976710, 30976718)], [0x94, 0x0a, 0xaf, 0xb6, 0x02, 0x00, 0x00, 0x7e]);
      assert.deepEqual([...buf.subarray(30981669, 30981673)], [0xd3, 0x47, 0x2b, 0x2b]);
    }
    // rokbot.3b header bell + routine webhook: only the template carries them.
    assert.equal(paired.settingsRebrand.homeBell.applied, true, paired.settingsRebrand.homeBell.reason);
    assert.equal(paired.settingsRebrand.homeBell.edits.length, 2);
    assert.equal(paired.settingsRebrand.routineWebhook.applied, true, paired.settingsRebrand.routineWebhook.reason);
    const templateConn = applySettingsMenu(applyConnectionEntry(applySettingsRebrand(plain.gatewayTemplateHbc).buffer).buffer).buffer;
    const templateBell = applyHomeBarBell(templateConn);
    assert.equal(templateBell.applied, true, templateBell.reason);
    const bellRanges = diffRanges(templateConn, templateBell.buffer);
    assert.equal(bellRanges.length, 3, JSON.stringify(bellRanges));
    assert.deepEqual(bellRanges[2], [templateBell.buffer.length - 20, 20]);
    assert.ok(bellRanges[0][1] <= 36 && bellRanges[1][1] <= 263, JSON.stringify(bellRanges));
    assert.ok(applyRoutineWebhook(templateBell.buffer).buffer.equals(paired.gatewayTemplateHbc));
    assert.equal(applyHomeBarBell(paired.gatewayTemplateHbc).applied, false, 'not applied twice');
    assert.equal(applyRoutineWebhook(paired.gatewayTemplateHbc).applied, false, 'routineWebhook not applied twice');
    assert.equal(applyHomeBarBell(rebrandOnly.buffer).applied, false, 'needs the connection entry no-op first');
    // listSort in the JSON (rokbot.5b): the live arrangement, always applied to the paired bundle
    // with one titles set; behaviour is checked in list-groups.test.mjs.
    assert.equal(meta.listSort.live, 1);
    assert.equal(meta.listSort.edits.length, 5);
    assert.deepEqual(listSortEdits(paired.gatewayTemplateHbc).edits.map(e => e.label), [
      'recencyOf: global.sorted ? last message : official recency',
      'recencyOf: global.sorted ? last message : official recency: property cache sizes',
      'SidebarSectionsView.resolve: sections <- FeedbackSheet.call(params)',
      'toggleSectionCollapsed: fold any id', 'SearchButton: FeedbackSheet(props, 1)',
    ]);
    const sorted = applyListSortEdits(paired.gatewayTemplateHbc, [...meta.listSort.edits, ...meta.listSort.titles.zh]);
    assert.ok(footerOk(sorted));
    const all = [...meta.listSort.edits, ...meta.listSort.titles.zh];
    const inEdit = i => i >= sorted.length - 20 || all.some(e => i >= e.offset && i < e.offset + e.original.length / 2);
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i] !== paired.gatewayTemplateHbc[i]) assert.ok(inEdit(i), `stray change at ${i}`);
    }

    // Runtime pairing (HermesPatcher.java equivalent) still synthesizes from the rebranded template.
    const runtime = synthesizeHermesBytecode(paired.gatewayTemplateHbc, meta, 'http://10.0.2.2:18080', 'tok');
    assert.ok(footerOk(runtime));
    assert.deepEqual([...runtime.subarray(30976710, 30976718)], [0x94, 0x0a, 0xaf, 0xb6, 0x02, 0x00, 0x00, 0x7e]);
  }
);

test(
  'Settings rebrand: real 1.27.0 (3283) bundle applies rebrand, connection entry, rokbot section, bell, and list sort',
  { skip: !XAPK_127 && 'Official grok-bot-1.27.0.xapk not found; set ROKBOT_ANDROID_TEST_XAPK_127' },
  () => {
    const orig = loadOfficialBundle(XAPK_127);
    const plain = patchHermesBundleSafely(orig, { rebrandSettings: false, versionCode: 3283 });
    const unpaired = patchHermesBundleSafely(orig, { versionCode: 3283 });
    assert.equal(plain.mode, 'bytepatch-unpaired');
    assert.equal(unpaired.mode, 'bytepatch-unpaired');
    assert.equal(unpaired.settingsRebrand.applied, true, unpaired.settingsRebrand.reason);
    assert.equal(unpaired.settingsRebrand.edits.length, 6);
    assert.ok(footerOk(unpaired.buffer));

    const rebrandOnly = applySettingsRebrand(plain.buffer);
    assert.equal(rebrandOnly.applied, true, rebrandOnly.reason);
    const withConnection = applyConnectionEntry(rebrandOnly.buffer);
    assert.equal(withConnection.applied, true, withConnection.reason);
    const withMenu = applySettingsMenu(withConnection.buffer);
    assert.equal(withMenu.applied, true, withMenu.reason);
    assert.ok(unpaired.buffer.equals(withMenu.buffer), '1.27 unpaired = rebrand + connection entry + rokbot section');
    assert.equal(unpaired.settingsRebrand.connectionEntry.applied, true);
    assert.equal(unpaired.settingsRebrand.settingsMenu.applied, true);

    // 1.27 AboutBlock +1017 title literal points at 416417, AboutBlock +1194 OTA note disabled,
    // SettingsSheet +2969 link group skipped, +3700 feedback group rebuilt, donor 6YgCQb -> "rokbot".
    const settingsOff = 34113089;
    const aboutOff = 34119839;
    assert.deepEqual([...unpaired.buffer.subarray(settingsOff + 2969, settingsOff + 2977)], [0x94, 0x0a, 0xaf, 0xb6, 0x02, 0x00, 0x00, 0x7e]);
    assert.deepEqual([...rebrandOnly.buffer.subarray(settingsOff + 3700, settingsOff + 3703)], [0xb0, 0x63, 0x1f]);
    assert.deepEqual([...unpaired.buffer.subarray(settingsOff + 3700, settingsOff + 3703)], [0xb0, 0x63, 0x13]);
    assert.deepEqual([...unpaired.buffer.subarray(aboutOff + 1192, aboutOff + 1196)], [0x94, 0x1b, 0xd3, 0x4b]);
    assert.equal(unpaired.buffer.readUInt32LE(aboutOff + 1017), 416417);

    // Re-applying is rejected (fail closed).
    assert.equal(applySettingsRebrand(unpaired.buffer).applied, false);
    assert.equal(applyConnectionEntry(unpaired.buffer).applied, false);
    assert.equal(applySettingsMenu(unpaired.buffer).applied, false);

    // Paired mode on 1.27.0: header bell + routine webhook + listSortEdits + synthesis.
    const paired = patchHermesBundleSafely(orig, { host: 'http://127.0.0.1:18080', token: 'tok-abc', versionCode: 3283 });
    assert.equal(paired.mode, 'bytepatch-hbc-synthesized');
    assert.equal(paired.settingsRebrand.applied, true);
    assert.equal(paired.settingsRebrand.connectionEntry.applied, true);
    assert.equal(paired.settingsRebrand.settingsMenu.applied, true);
    assert.equal(paired.settingsRebrand.homeBell.applied, true, paired.settingsRebrand.homeBell.reason);
    assert.equal(paired.settingsRebrand.homeBell.edits.length, 2);
    assert.equal(paired.settingsRebrand.routineWebhook.applied, true, paired.settingsRebrand.routineWebhook.reason);
    const meta = JSON.parse(paired.gatewayTemplateJson.toString('utf8'));
    assert.equal(meta.templateSha256, crypto.createHash('sha256').update(paired.gatewayTemplateHbc).digest('hex'));
    assert.equal(meta.bodyOffset, 41996148);
    assert.equal(meta.bodyLengthOffset, 42023192);
    assert.ok(footerOk(paired.gatewayTemplateHbc));
    assert.ok(footerOk(paired.buffer));

    const templateConn = applySettingsMenu(applyConnectionEntry(applySettingsRebrand(plain.gatewayTemplateHbc).buffer).buffer).buffer;
    const templateBell = applyHomeBarBell(templateConn);
    assert.equal(templateBell.applied, true, templateBell.reason);
    assert.ok(applyRoutineWebhook(templateBell.buffer).buffer.equals(paired.gatewayTemplateHbc));
    assert.equal(applyHomeBarBell(paired.gatewayTemplateHbc).applied, false, 'not applied twice');
    assert.equal(applyRoutineWebhook(paired.gatewayTemplateHbc).applied, false, 'routineWebhook not applied twice');
    assert.equal(applyHomeBarBell(rebrandOnly.buffer).applied, false, 'needs connection entry first');

    assert.equal(meta.listSort.live, 1);
    assert.equal(meta.listSort.edits.length, 5);
    assert.deepEqual(listSortEdits(paired.gatewayTemplateHbc).edits.map(e => e.label), [
      'recencyOf: global.sorted ? last message : official recency',
      'recencyOf: global.sorted ? last message : official recency: property cache sizes',
      'SidebarSectionsView.resolve: sections <- FeedbackSheet.call(params)',
      'toggleSectionCollapsed: fold any id',
      'SearchButton: FeedbackSheet(props, 1)',
    ]);
    const sorted = applyListSortEdits(paired.gatewayTemplateHbc, [...meta.listSort.edits, ...meta.listSort.titles.zh]);
    assert.ok(footerOk(sorted));
    const runtime = synthesizeHermesBytecode(paired.gatewayTemplateHbc, meta, 'http://10.0.2.2:18080', 'tok');
    assert.ok(footerOk(runtime));
    assert.deepEqual([...runtime.subarray(settingsOff + 2969, settingsOff + 2977)], [0x94, 0x0a, 0xaf, 0xb6, 0x02, 0x00, 0x00, 0x7e]);
  }
);
