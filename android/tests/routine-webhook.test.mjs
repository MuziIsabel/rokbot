import assert from 'node:assert/strict';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  disassembleFunction,
  opcodeName,
  readAllStrings,
  readFunction,
  readLayout,
} from '../patchers/hbc-bundle.mjs';
import { applyRoutineWebhook } from '../patchers/hermes-settings.mjs';
import { entryBytes, readZip } from '../patchers/signing.mjs';

const NATIVE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_ROOT = path.resolve(NATIVE_ROOT, '..');
const SOURCE_DIR = path.join(NATIVE_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');

function resolveXapk(filename, envVar) {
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

const XAPK_126 = resolveXapk('grok-bot-1.26.0.xapk', 'ROKBOT_ANDROID_TEST_XAPK');
const XAPK_127 = resolveXapk('grok-bot-1.27.0.xapk', 'ROKBOT_ANDROID_TEST_XAPK_127');

function loadOfficialBundle(xapkPath) {
  const xapk = readZip(fs.readFileSync(xapkPath));
  const base = readZip(entryBytes(xapk.entries.find(e => e.name === 'ai.x.grok.bot.apk')));
  return entryBytes(base.entries.find(e => e.name === 'assets/index.android.bundle'));
}

const footerOk = buf =>
  buf.subarray(buf.length - 20).equals(crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest());

test('applyRoutineWebhook fails closed on non-HBC input', () => {
  const junk = Buffer.alloc(4096, 0x22);
  const res = applyRoutineWebhook(junk);
  assert.equal(res.applied, false);
  assert.equal(res.buffer, junk);
  assert.deepEqual(res.edits, []);
});

for (const [label, xapkPath] of [
  ['1.26.0', XAPK_126],
  ['1.27.0', XAPK_127],
]) {
  test(
    `applyRoutineWebhook patches ${label} ?anon_0_webhookCredential in place and disassembles cleanly`,
    { skip: !xapkPath && `Official ${label} xapk not found` },
    () => {
      const orig = loadOfficialBundle(xapkPath);
      const patched = applyRoutineWebhook(orig);
      assert.equal(patched.applied, true, patched.reason);
      assert.equal(patched.buffer.length, orig.length);
      assert.ok(footerOk(patched.buffer));

      // Re-applying must fail closed.
      assert.equal(applyRoutineWebhook(patched.buffer).applied, false);

      const L = readLayout(patched.buffer);
      const strings = readAllStrings(patched.buffer, L);
      let found = null;
      for (let fid = 0; fid < L.functionCount; fid++) {
        let fn = readFunction(patched.buffer, L, fid);
        if (fn.overflowed && fn.fullHeader) fn = { ...fn, offset: fn.fullHeader.offset, size: fn.fullHeader.size };
        const name = strings[fn.nameIdB] || strings[fn.nameId] || '';
        if (name === '?anon_0_webhookCredential' && fn.size === 484) {
          found = fn;
          break;
        }
      }
      assert.ok(found, '?anon_0_webhookCredential (484B) must exist');
      const dis = disassembleFunction(patched.buffer, L, found, { strings });
      assert.equal(dis.complete, true);
      const ops = dis.instructions
        .filter(ins => ins.rel >= 260 && ins.rel < 313 && opcodeName(ins.op) !== 'AsyncBreakCheck')
        .map(ins => ({ rel: ins.rel, op: opcodeName(ins.op), text: ins.text }));
      assert.deepEqual(
        ops.map(o => o.op),
        ['GetById', 'JmpFalse', 'GetByIdShort', 'LoadConstString', 'StoreNPToEnvironment', 'Call3', 'Jmp'],
      );
      const gatewayId = strings.indexOf('gateway');
      const callId = strings.indexOf('call');
      const credId = strings.indexOf('webhookCredential');
      assert.match(ops[0].text, new RegExp(`a3=${gatewayId}$`));
      assert.match(ops[2].text, new RegExp(`a3=${callId}$`));
      assert.match(ops[3].text, new RegExp(`a1=${credId}$`));
    },
  );
}

for (const name of [
  'NetworkInterceptor.java',
  'R8OkHttpInterceptor.java',
  'R8OkHttpInterceptor126.java',
  'R8OkHttpInterceptor127.java',
]) {
  test(`${name} rewrites /api/webhookCredential in both cloud-redirect and direct-server paths without logging secrets`, () => {
    const source = fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
    assert.match(source, /boolean isWebhookCredential = "POST"\.equals\(httpMethod\)\s*&& GatewayEndpointRouter\.isWebhookCredentialAliasPath\(path\);/);
    const flags = source.match(/\(isVoiceMint \|\| [^)]*\)/g) ?? [];
    assert.equal(flags.filter(list => list.includes('isWebhookCredential')).length, 2);

    const credBranch = source.indexOf('} else if (isWebhookCredential) {');
    const userProfileBranch = source.indexOf('} else if (isUserProfile) {');
    assert.ok(credBranch > 0 && credBranch < userProfileBranch, 'isWebhookCredential branch precedes isUserProfile');

    // Direct-server Section 4 rewrite.
    const directSection = source.slice(source.indexOf('// 4. Direct local Host calls'));
    assert.match(directSection, /GatewayEndpointRouter\.isWebhookCredentialAliasPath\(path\)/);
    assert.match(directSection, /GatewayEndpointRouter\.normalizeWebhookCredentialBody\(/);
    assert.match(directSection, /GatewayEndpointRouter\.rewriteWebhookCredentialUrl\(/);

    // Must not log webhook credential request/response bodies.
    assert.doesNotMatch(source, /Log\.[a-z]+\([^)]*(webhook|credBody)/i);
  });
}

test('committed classes2.dex contains routine webhook credential routing helpers', () => {
  const dex = fs.readFileSync(path.join(NATIVE_ROOT, 'bin/classes2.dex'));
  for (const sym of [
    '/api/webhookCredential',
    '/api/getAutomationWebhookCredential',
    'normalizeWebhookCredentialBody',
    'rewriteWebhookCredentialUrl',
  ]) {
    assert.ok(dex.includes(Buffer.from(sym)), `classes2.dex includes ${sym}`);
  }
});

test('GatewayEndpointRouter webhook credential helpers (JVM)', t => {
  const sdk = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk')]
    .find(dir => dir && fs.existsSync(path.join(dir, 'platforms/android-36/android.jar')));
  const javac = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => { try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; } });
  if (!sdk || !javac) return t.skip('Android SDK (android-36) and a JDK are required');
  const java = javac.endsWith('javac') ? javac.slice(0, -1) : 'java';
  const androidJar = path.join(sdk, 'platforms/android-36/android.jar');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-routine-webhook-jvm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Minimal offline org.json test stub implementing the subset used by GatewayEndpointRouter.
  const jsonStubDir = path.join(tmp, 'json-stub/org/json');
  fs.mkdirSync(jsonStubDir, { recursive: true });
  fs.writeFileSync(path.join(jsonStubDir, 'JSONObject.java'), `package org.json;
import java.util.*;
public class JSONObject {
    private final Map<String, Object> map = new LinkedHashMap<>();
    public JSONObject() {}
    public JSONObject(String raw) {
        if (raw == null) throw new RuntimeException("null");
        String s = raw.trim();
        if (!s.startsWith("{") || !s.endsWith("}")) throw new RuntimeException("not object");
        String inner = s.substring(1, s.length() - 1).trim();
        if (inner.isEmpty()) return;
        for (String pair : inner.split(",")) {
            int colon = pair.indexOf(':');
            if (colon < 0) throw new RuntimeException("bad pair");
            String k = unquote(pair.substring(0, colon).trim());
            String vRaw = pair.substring(colon + 1).trim();
            if (vRaw.startsWith("\\"")) map.put(k, unquote(vRaw));
            else if ("null".equals(vRaw)) map.put(k, null);
            else map.put(k, vRaw);
        }
    }
    private static String unquote(String q) {
        if (!q.startsWith("\\"") || !q.endsWith("\\"")) throw new RuntimeException("not string");
        return q.substring(1, q.length() - 1);
    }
    public Object opt(String key) { return map.get(key); }
    public String optString(String key, String fallback) {
        Object v = map.get(key);
        return v == null ? fallback : String.valueOf(v);
    }
    public JSONObject put(String key, Object val) { map.put(key, val); return this; }
    @Override public String toString() {
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, Object> e : map.entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append('"').append(e.getKey()).append("\\":");
            Object v = e.getValue();
            if (v instanceof String) sb.append('"').append(v).append('"');
            else sb.append(v);
        }
        return sb.append('}').toString();
    }
}
`);
  fs.writeFileSync(path.join(jsonStubDir, 'JSONArray.java'), `package org.json; public class JSONArray { public JSONArray(String s) {} public int length() { return 0; } public String optString(int i) { return ""; } }`);
  fs.writeFileSync(path.join(jsonStubDir, 'JSONException.java'), `package org.json; public class JSONException extends RuntimeException { public JSONException(String m) { super(m); } }`);

  const jsonClasses = path.join(tmp, 'json-classes');
  fs.mkdirSync(jsonClasses, { recursive: true });
  cp.execFileSync(javac, [
    '--release', '17', '-encoding', 'UTF-8', '-d', jsonClasses,
    path.join(jsonStubDir, 'JSONObject.java'),
    path.join(jsonStubDir, 'JSONArray.java'),
    path.join(jsonStubDir, 'JSONException.java'),
  ], { stdio: 'pipe' });

  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.java')) files.push(full);
    }
  };
  walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'));
  walk(path.join(NATIVE_ROOT, 'companion/src/main/java'));

  const harnessDir = path.join(tmp, 'src/dev/rokbot/nativeapp');
  fs.mkdirSync(harnessDir, { recursive: true });
  const harness = path.join(harnessDir, 'RoutineWebhookHarness.java');
  fs.writeFileSync(harness, `package dev.rokbot.nativeapp;

import java.nio.charset.StandardCharsets;

public class RoutineWebhookHarness {
    static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
    }
    static byte[] bytes(String s) { return s.getBytes(StandardCharsets.UTF_8); }

    public static void main(String[] args) {
        check(GatewayEndpointRouter.isWebhookCredentialAliasPath("/api/webhookCredential"), "alias matched");
        check(!GatewayEndpointRouter.isWebhookCredentialAliasPath("/api/getAutomationWebhookCredential"), "host path not alias");
        check(!GatewayEndpointRouter.isWebhookCredentialAliasPath(null), "null safe");

        check("/api/getAutomationWebhookCredential".equals(
                GatewayEndpointRouter.rewriteRpcPath("/api/webhookCredential")), "rewriteRpcPath");

        check("http://10.0.2.2:18092/api/getAutomationWebhookCredential".equals(
                GatewayEndpointRouter.rewriteWebhookCredentialUrl("http://10.0.2.2:18092/api/webhookCredential")), "direct rewrite");
        check("http://127.0.0.1:45678/api/getAutomationWebhookCredential?foo=1#frag".equals(
                GatewayEndpointRouter.rewriteWebhookCredentialUrl("http://127.0.0.1:45678/api/webhookCredential?foo=1#frag")), "tailcat + query + frag");
        check(GatewayEndpointRouter.rewriteWebhookCredentialUrl("http://10.0.2.2:18092/api/getAgent") == null, "other path untouched");
        check(GatewayEndpointRouter.rewriteWebhookCredentialUrl(null) == null, "null url");

        byte[] fromAgentId = GatewayEndpointRouter.normalizeWebhookCredentialBody(
                bytes("{\\"agentId\\":\\"bot-1\\",\\"automationId\\":\\"webhook\\"}"));
        check(fromAgentId != null, "agentId normalized");
        String s1 = new String(fromAgentId, StandardCharsets.UTF_8);
        check(s1.contains("\\"id\\":\\"bot-1\\"") && s1.contains("\\"automationId\\":\\"webhook\\"") && !s1.contains("agentId"),
                "output maps agentId -> id: " + s1);

        byte[] fromId = GatewayEndpointRouter.normalizeWebhookCredentialBody(
                bytes("{\\"id\\":\\"bot-2\\",\\"automationId\\":\\"auto-9\\"}"));
        check(fromId != null, "existing id accepted");
        String s2 = new String(fromId, StandardCharsets.UTF_8);
        check(s2.contains("\\"id\\":\\"bot-2\\"") && s2.contains("\\"automationId\\":\\"auto-9\\""), "id preserved: " + s2);

        check(GatewayEndpointRouter.normalizeWebhookCredentialBody(bytes("{\\"agentId\\":\\"bot-1\\"}")) == null, "missing automationId rejected");
        check(GatewayEndpointRouter.normalizeWebhookCredentialBody(bytes("{\\"automationId\\":\\"webhook\\"}")) == null, "missing id rejected");
        check(GatewayEndpointRouter.normalizeWebhookCredentialBody(bytes("{\\"agentId\\":\\"\\",\\"automationId\\":\\"webhook\\"}")) == null, "empty id rejected");
        check(GatewayEndpointRouter.normalizeWebhookCredentialBody(bytes("not json")) == null, "invalid json rejected");
        check(GatewayEndpointRouter.normalizeWebhookCredentialBody(null) == null, "null body rejected");
        System.out.println("ROUTINE_WEBHOOK_JVM_OK");
    }
}
`);
  const classesDir = path.join(tmp, 'classes');
  fs.mkdirSync(classesDir, { recursive: true });
  cp.execFileSync(javac, [
    '--release', '17', '-encoding', 'UTF-8',
    '-cp', androidJar,
    '-d', classesDir,
    ...files, harness,
  ], { stdio: 'pipe' });
  const result = cp.execFileSync(java, [
    '-cp', `${jsonClasses}:${classesDir}:${androidJar}`,
    'dev.rokbot.nativeapp.RoutineWebhookHarness',
  ], { encoding: 'utf8' });
  assert.match(result, /ROUTINE_WEBHOOK_JVM_OK/);
});
