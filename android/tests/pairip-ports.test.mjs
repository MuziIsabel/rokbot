// Pairip VM bridge regression guards: every Pairip-virtualized Activity lifecycle method of the
// pinned 1.26.0 (3212) build must run a real port (or cancel cleanly) instead of only super.X(),
// which left expo-video's FullscreenPlayerActivity half-built and crashed in onPostCreate.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { entryBytes, readZip } from '../patchers/signing.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const COMPANION = path.join(PROJECT_ROOT, 'android/companion/src/main/java/dev/rokbot/nativeapp');

// VM id -> virtualized method in the official 1.26.0 (3212) dex (dexdump of VMRunner.invoke call sites).
const ACTIVITY_VM_IDS = {
  '0S9N6t3pFyc7VPPl': 'expo.modules.video.FullscreenPlayerActivity.onCreate',
  'I5hfm577V3jsppLY': 'expo.modules.video.FullscreenPlayerActivity.onDestroy',
  'v9LqZUpcQtcB3Nwo': 'expo.modules.video.FullscreenPlayerActivity.onPause',
  'RKuIoSarf15NBRcX': 'expo.modules.webbrowser.BrowserProxyActivity.onCreate',
  '5q5q5Yxdr81312tm': 'com.canhub.cropper.CropImageActivity.onCreate',
  'L9rRYkEWpLsSoOnW': 'com.google.android.play.core.common.PlayCoreDialogWrapperActivity.onCreate',
  'GU0LCjESbvj9UT2P': 'com.braze.ui.BrazeWebViewActivity.onCreate',
  'sAkN0RxZouDqCE6s': 'com.android.billingclient.api.ProxyBillingActivity.onCreate',
  'SoGry6x665HebzTB': 'com.android.billingclient.api.ProxyBillingActivityV2.onCreate',
  'uX2I4kjoqIXRjoXt': 'com.google.android.gms.auth.api.signin.internal.SignInHubActivity.onCreate',
  'wbaeflvl3wYdHcnN': 'ai.x.grok.bot.MainActivity.onCreate',
  'emzAGhE56MI9lYhl': 'com.android.billingclient.api.ProxyBillingActivity.onDestroy',
};

function bridgeSource() {
  return fs.readFileSync(path.join(COMPANION, 'PairipVmBridge.java'), 'utf8');
}

/** Returns the statements executed for `case "<id>":` (through the first return statement). */
function caseBody(src, id) {
  const at = src.indexOf(`case "${id}":`);
  assert.ok(at >= 0, `PairipVmBridge must handle VM id ${id} (${ACTIVITY_VM_IDS[id]})`);
  const rest = src.slice(at);
  // Skip the fall-through group of case labels and trailing comments.
  const body = rest.replace(/^(\s*case "[^"]+":\s*(\/\/[^\n]*)?\s*)+/, '');
  const ret = body.indexOf('return');
  return body.slice(0, body.indexOf(';', ret) + 1);
}

test('Pairip bridge routes every virtualized 1.26.0 Activity lifecycle method to a port, not super-only', () => {
  const src = bridgeSource();
  const expectations = {
    '0S9N6t3pFyc7VPPl': /portedOnCreate\(vmId, args, PairipActivityPorts\.FULLSCREEN_PLAYER\)/,
    'I5hfm577V3jsppLY': /fullscreenPlayerOnDestroy/,
    'v9LqZUpcQtcB3Nwo': /fullscreenPlayerOnPause/,
    'RKuIoSarf15NBRcX': /PairipActivityPorts\.BROWSER_PROXY/,
    '5q5q5Yxdr81312tm': /PairipActivityPorts\.CROP_IMAGE/,
    'L9rRYkEWpLsSoOnW': /PairipActivityPorts\.PLAY_CORE_DIALOG/,
    'GU0LCjESbvj9UT2P': /PairipActivityPorts\.BRAZE_WEBVIEW/,
    'sAkN0RxZouDqCE6s': /cancelUnsupportedOnCreate/,
    'SoGry6x665HebzTB': /cancelUnsupportedOnCreate/,
    'uX2I4kjoqIXRjoXt': /cancelUnsupportedOnCreate/,
    'wbaeflvl3wYdHcnN': /handleMainActivityOnCreate/,
    'emzAGhE56MI9lYhl': /onDestroy\$001/,
  };
  for (const [id, re] of Object.entries(expectations)) {
    const body = caseBody(src, id);
    assert.match(body, re, `${ACTIVITY_VM_IDS[id]} (${id}) routed to: ${body.trim().split('\n')[0]}`);
    if (id !== 'emzAGhE56MI9lYhl') {
      assert.doesNotMatch(body, /handleGenericActivityOnCreate\(args\);\s*$/, `${id} must not be super-only`);
    }
  }
});

test('Pairip ports replay upstream bodies through pinned trampolines and fail closed', () => {
  const ports = fs.readFileSync(path.join(COMPANION, 'PairipActivityPorts.java'), 'utf8');
  // expo-video sdk-57 FullscreenPlayerActivity.onCreate: intent extras, VideoManager lookup, layout,
  // lateinit fields read by onPostCreate (a=mContentView, d=playerView, e=videoView), player handoff.
  for (const needle of [
    '"player_uuid"', '"fullscreen_options"', '"f$007"', '"fullscreen_player_activity"', '"enclosing_layout"',
    '"player_view"', 'setField(act, fpa, "a", content)', 'setField(act, fpa, "d", playerView)',
    'setField(act, fpa, "e", videoView)', '"U", exo, oldPlayerView, playerView', '"o$019"', '"p$020"',
    // onPause / onDestroy bodies
    '"y3$001"', '"pause$006"', '"onPause$009"', '"exitFullscreen$004"', '"y$005"', '"x$006"',
    // expo-web-browser BrowserProxyActivity
    '"expo.modules.webbrowser.EXTRA_URL"', '"expo.modules.webbrowser.EXTRA_CUSTOM_TABS_INTENT_DATA"', '"a$012"',
    // CanHub cropper / Play Core
    '"CROP_IMAGE_EXTRA_BUNDLE"', '"setImageUriAsync$010"', '"confirmation_intent"', '"result_receiver"',
  ]) {
    assert.ok(ports.includes(needle), `PairipActivityPorts.java must contain ${needle}`);
  }
  // A failed port must finish the Activity instead of letting onStart/onPostCreate run half-built.
  assert.match(bridgeSource(), /onCreate port failed; finishing[\s\S]{0,200}act\.finish\(\)/);
  assert.match(ports, /finishQuietly\(act, "fullscreen setup failed", t\)/);

  const dex = fs.readFileSync(path.join(PROJECT_ROOT, 'android/bin/classes2.dex'));
  for (const s of ['Ldev/rokbot/nativeapp/PairipActivityPorts;', 'fullscreen_options', 'Ldev/rokbot/nativeapp/HostProfile;']) {
    assert.ok(dex.includes(Buffer.from(s)), `android/bin/classes2.dex must be rebuilt with ${s}`);
  }
});

function resolveXapk() {
  if (process.env.ROKBOT_ANDROID_TEST_XAPK !== undefined) {
    const p = process.env.ROKBOT_ANDROID_TEST_XAPK.trim();
    return p && fs.existsSync(p) ? p : null;
  }
  return [
    path.join(PROJECT_ROOT, 'inputs/android/grok-bot-1.26.0.xapk'),
    '/Volumes/ORICO/grokbot/inputs/android/grok-bot-1.26.0.xapk',
  ].find(p => fs.existsSync(p)) || null;
}

function resolveDexdump() {
  const roots = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk'),
    '/Users/lianqishi/Library/Android/sdk', '/Volumes/ORICO/android/sdk'].filter(Boolean);
  for (const r of roots) {
    const p = path.join(r, 'build-tools/36.0.0/dexdump');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const XAPK = resolveXapk();
const DEXDUMP = resolveDexdump();

test(
  'Pairip bridge covers every VMRunner.invoke site of the official 1.26.0 dex that sits on an Activity lifecycle method',
  { skip: (!XAPK && 'Official grok-bot-1.26.0.xapk not found; set ROKBOT_ANDROID_TEST_XAPK') || (!DEXDUMP && 'dexdump not found') },
  () => {
    const xapk = readZip(fs.readFileSync(XAPK));
    const base = readZip(entryBytes(xapk.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-pairip-'));
    const sites = new Map();
    try {
      for (const e of base.entries.filter(x => /^classes\d*\.dex$/.test(x.name))) {
        const f = path.join(tmp, e.name);
        fs.writeFileSync(f, entryBytes(e));
        const out = cp.execFileSync(DEXDUMP, ['-d', f], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
        let cls = null; let pendingName = null; let method = null; let lastId = null;
        for (const line of out.split('\n')) {
          let m;
          if ((m = /^\s+Class descriptor\s+:\s+'L(.+);'/.exec(line))) { cls = m[1].replace(/\//g, '.'); continue; }
          if ((m = /^\s+name\s+:\s+'(.+)'/.exec(line))) { pendingName = m[1]; continue; }
          if (pendingName && /^\s+type\s+:/.test(line)) { method = pendingName; pendingName = null; continue; }
          if ((m = /const-string(?:\/jumbo)? v\d+, "([A-Za-z0-9]{16})"/.exec(line))) { lastId = m[1]; continue; }
          if (lastId && line.includes('Lcom/pairip/VMRunner;.invoke')) { sites.set(lastId, `${cls}.${method}`); lastId = null; }
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    assert.ok(sites.size >= 15, `expected the pinned build's Pairip VM sites, got ${sites.size}`);
    const src = bridgeSource();
    const lifecycle = [...sites].filter(([, where]) => /\.(onCreate|onDestroy|onPause|onResume|onStart|onStop)$/.test(where)
      && !/MainApplication\.onCreate$/.test(where));
    for (const [id, where] of lifecycle) {
      assert.equal(ACTIVITY_VM_IDS[id], where, `VM id ${id} (${where}) must be in the audited Activity table`);
      assert.ok(src.includes(`case "${id}":`), `PairipVmBridge must dispatch ${id} (${where})`);
    }
    assert.equal(lifecycle.length, Object.keys(ACTIVITY_VM_IDS).length, 'audited table must match the dex exactly');
  }
);

// ---- 1.27.0 (3283): the same FullscreenPlayerActivity bodies run under NEW VM ids and renamed R8 members.
// Before the fix these three ids sat in the generic "super.onCreate only" fallback, so onPostCreate
// crashed on lateinit mContentView (Vj.H) the moment the user tapped fullscreen.
const FULLSCREEN_127_IDS = {
  'PskTzHalyTgab4dc': { where: 'expo.modules.video.FullscreenPlayerActivity.onCreate', port: /portedFullscreenOnCreate127\(vmId, args\)/ },
  'r2XMZAdq0c4jH6il': { where: 'expo.modules.video.FullscreenPlayerActivity.onDestroy', port: /fullscreenPlayerOnDestroy127/ },
  'RT7lhdGIBjgOhHmo': { where: 'expo.modules.video.FullscreenPlayerActivity.onPause', port: /fullscreenPlayerOnPause127/ },
};

test('1.27.0 FullscreenPlayerActivity VM ids are routed to the fullscreen port, not the generic super-only fallback', () => {
  const src = bridgeSource();
  for (const [id, { where, port }] of Object.entries(FULLSCREEN_127_IDS)) {
    // The id must be its own case (not part of a fall-through label group that reaches handleGenericActivityOnCreate).
    const at = src.indexOf(`case "${id}":`);
    assert.ok(at >= 0, `PairipVmBridge must handle ${id} (${where})`);
    const after = src.slice(at + `case "${id}":`.length).trimStart();
    assert.ok(!after.startsWith('case '), `${id} must not fall through a shared label group`);
    const body = caseBody(src, id);
    assert.match(body, port, `${where} (${id}) must run the 1.27.0 port, got: ${body.trim().split('\n')[0]}`);
    // Only a wrong-class guard may fall back to super-only; the fullscreen class itself always takes the port.
    if (id === 'PskTzHalyTgab4dc') {
      assert.doesNotMatch(body.replace(/handleGenericActivityOnCreate\(args\); *\n? *return null;\s*}\s*try/, ''), /^\s*handleGenericActivityOnCreate\(args\);\s*return null;\s*$/, `${id} must not be super-only`);
    } else {
      assert.match(body, /activityArg\(args, PairipActivityPorts\.FULLSCREEN_PLAYER\)[\s\S]*?if \(act != null\) \{\s*PairipActivityPorts\.\w+127\(act\)/, `${id} must validate the class, then run the port`);
    }
  }
  // The legacy 1.26.0 ids keep their original port.
  assert.match(caseBody(src, '0S9N6t3pFyc7VPPl'), /portedOnCreate\(vmId, args, PairipActivityPorts\.FULLSCREEN_PLAYER\)/);
  assert.match(caseBody(src, 'I5hfm577V3jsppLY'), /fullscreenPlayerOnDestroy/);
  assert.match(caseBody(src, 'v9LqZUpcQtcB3Nwo'), /fullscreenPlayerOnPause/);
});

test('1.27.0 fullscreen port resolves members by name/type and degrades to finish() instead of crashing', () => {
  const ports = fs.readFileSync(path.join(COMPANION, 'PairipActivityPorts.java'), 'utf8');
  const start = ports.indexOf('expo-video fullscreen, 1.27.0');
  const end = ports.indexOf('expo-web-browser proxy');
  assert.ok(start > 0 && end > start, '1.27.0 fullscreen section missing');
  // Strip comments: they legitimately mention the old 1.26.0 names.
  const port = ports.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // No pinned R8 class names or fixed trampoline suffixes in the 1.27.0 section.
  for (const pinned of ['"Bj.h"', '"Fj.c"', '"Fj.i"', 'VIDEO_MANAGER', 'ORIENTATION_HELPER', 'PIP_UTILS', '$001', '$007', '$019']) {
    assert.ok(!port.includes(pinned), `1.27.0 port must not hard-code ${pinned}`);
  }
  // Trampolines are looked up by "<name>$" prefix + static + parameter types.
  assert.match(port, /findTrampoline\(Class<\?> owner, String name, Object\.\.\. args\)/);
  assert.match(port, /startsWith\(prefix\)/);
  // A missing member degrades: critical step failure finishes the Activity (after super.onCreate).
  assert.match(port, /callTrampoline\(fpa, "onCreate", act, saved\)[\s\S]{0,400}finishQuietly\(act, "1\.27\.0 fullscreen port failed", t\)/);
  // Optional steps (orientation helper, PiP, captioning) are skipped, never fatal.
  for (const optional of ['orientation helper unavailable', 'PiP params skipped', 'captioning cleanup skipped']) {
    assert.ok(port.includes(optional), `optional step must degrade: ${optional}`);
  }
  // onPause always reaches super.onPause and onDestroy runs super.onDestroy first; neither throws.
  assert.match(port, /fullscreenPlayerOnPause127[\s\S]*finally \{[\s\S]*callTrampoline\(fpa, "onPause", act\)/);
  assert.match(port, /fullscreenPlayerOnDestroy127[\s\S]*callTrampoline\(fpa, "onDestroy", act\)/);
  // Class is validated before anything is touched.
  const bridge = bridgeSource();
  assert.match(bridge, /portedFullscreenOnCreate127[\s\S]{0,400}activityArg\(args, PairipActivityPorts\.FULLSCREEN_PLAYER\)/);
  assert.match(bridge, /FullscreenPlayerActivity 1\.27\.0 onCreate port failed; finishing[\s\S]{0,300}act\.finish\(\)/);
});

test('rebuilt classes2.dex ships the 1.27.0 fullscreen port', () => {
  const dex = fs.readFileSync(path.join(PROJECT_ROOT, 'android/bin/classes2.dex'));
  for (const s of ['fullscreenPlayerOnCreate127', 'fullscreenPlayerOnPause127', 'fullscreenPlayerOnDestroy127', 'findTrampoline']) {
    assert.ok(dex.includes(Buffer.from(s)), `android/bin/classes2.dex must be rebuilt with ${s}`);
  }
});
