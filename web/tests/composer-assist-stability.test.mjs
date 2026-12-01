// The composer assist suggestion strip must stay put while a turn streams (issue #104): the busy
// signal flaps (the Stop button / the sidebar badge blink), and the streaming reply's row key is
// rewritten every tick. The strip settles both with a per-Bot hold and a stable tail key.
//
// These are behaviour tests: they go in through the exported API (inspectTranscript(doc, agentId),
// createStreamStability), never by asserting on the source text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const assist = require('../../mac/clients/desktop/composer-assist.cjs');

// ---- a small stand-in for the 1.3.0 main page ------------------------------------------------
// One message row = { role, key, streaming, text }. The transcript holds .sand-virtual-transcript
// rows; the composer form holds an optional Stop button; the sidebar holds the Bot's working badge.
function rowEl({ role = 'assistant', key = '', streaming = false, text = 'hi' } = {}) {
  const anchor = {
    getAttribute: name => (name === 'data-role' ? role : null),
    textContent: text,
    querySelector: () => null,
  };
  return {
    hasAttribute: () => true,
    getAttribute: name => (name === 'data-row-key' ? key : null),
    lastElementChild: { textContent: '0:00' },
    querySelector: sel => {
      const s = String(sel);
      if (s.includes('data-role')) return anchor;                              // entryOfRow
      if (streaming && (s.includes('spinner') || s.includes('data-streaming'))) return { spinning: true };
      return null;
    },
  };
}

// A separate fake page per Bot: { rows: [...], stop: bool, workingBadge: string|null }.
function page({ rows = [], stop = false, workingBadge = null } = {}) {
  const transcript = {
    querySelectorAll: sel => (String(sel).includes('data-row-key') ? rows : []),
  };
  const doc = {
    querySelector: sel => {
      const s = String(sel);
      if (s === '.sand-virtual-transcript') return transcript;
      if (s.includes('Stop') || s.includes('停止')) return stop ? { tag: 'button' } : null;
      if (s.includes('.sand-agent-item[data-agent-id=')) {
        // Match only this Bot's sidebar row: the badge belongs to workingBadge.
        const id = (s.match(/data-agent-id="([^"]+)"/) || [])[1] || '';
        return workingBadge && workingBadge === id ? { badge: true } : null;
      }
      if (s.includes('.sand-kit-working-badge')) return workingBadge ? { badge: true } : null;
      return null;
    },
  };
  return { doc, rows, setStop(v) { this.stop = v; }, setBadge(id) { this.badge = id; } };
}

// A controllable clock the hold tests can drive without real waiting.
function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}

// ---- 1) hysteresis: 800ms to busy, 1200ms to idle, no flip on a short blip -------------------
test('stream hold: busy after 800ms, idle after 1200ms, and a 200ms blip never flips', () => {
  const c = clock();
  const hold = assist.createStreamStability({ now: c.now });

  // Busy: not before 800ms, yes from 800ms on.
  assert.equal(hold.observe('agent-a', true), false, 't0: first sighting is not busy yet');
  c.advance(799);
  assert.equal(hold.observe('agent-a', true), false, '799ms: still not busy');
  c.advance(1);
  assert.equal(hold.observe('agent-a', true), true, '800ms: busy');

  // Idle: not before 1200ms after busy stops, yes from 1200ms on. The idle stretch starts now.
  assert.equal(hold.observe('agent-a', false), true, 'busy holds right after it stops');
  c.advance(1_199);
  assert.equal(hold.observe('agent-a', false), true, '1199ms idle: still busy');
  c.advance(1);
  assert.equal(hold.observe('agent-a', false), false, '1200ms idle: idle again');

  // A short blip (200ms) between two busy samples does not flip the state.
  const c2 = clock();
  const hold2 = assist.createStreamStability({ now: c2.now });
  hold2.observe('agent-b', true);
  c2.advance(800);
  assert.equal(hold2.observe('agent-b', true), true);
  c2.advance(200);
  assert.equal(hold2.observe('agent-b', false), true, 'a 200ms gap does not flip to idle');
  c2.advance(200);
  assert.equal(hold2.observe('agent-b', true), true, 'back busy at once: no flip');
  assert.equal(assist.STREAM_BUSY_HOLD_MS, 800);
  assert.equal(assist.STREAM_IDLE_HOLD_MS, 1_200);
});

// ---- 2) cross-Bot isolation, through inspectTranscript(doc, agentId) -------------------------
test('two Bots: while A streams, inspectTranscript(docB, "agent-b") is not streaming (behaviour)', () => {
  const docA = page({ rows: [rowEl({ role: 'assistant', key: 'a-1@1' })], stop: true }).doc;
  const docB = page({ rows: [rowEl({ role: 'assistant', key: 'b-1@1' })], stop: false }).doc;

  // Drive A to busy through the real entry point, sampled until the hold has elapsed.
  let aBusy = false;
  const t0 = Date.now();
  while (!aBusy && Date.now() - t0 < 3_000) {
    aBusy = assist.inspectTranscript(docA, 'agent-a').streaming;
    if (!aBusy) { const w = Date.now() + 50; while (Date.now() < w) {} }
  }
  assert.equal(aBusy, true, 'A is streaming');

  // B has its own page and its own Bot id: it must not inherit A's busy state.
  const b = assist.inspectTranscript(docB, 'agent-b');
  assert.equal(b.streaming, false, 'B is idle while A streams');
  assert.equal(b.signature, 'rows:1:b-1@1');
});

// ---- 3) signature: steady while the tail row streams, real again once done ------------------
test('signature: a streaming tail row keeps one key; its real key returns when it is done', () => {
  const streamDoc = key => page({ rows: [rowEl({ role: 'user', key: 'u-1' }),
    rowEl({ role: 'assistant', key, streaming: true, text: '部分' })] }).doc;

  // The renderer rewrites the last row's key on every tick of the turn.
  const s1 = assist.inspectTranscript(streamDoc('reply:r1:t1'), 'agent-s').signature;
  const s2 = assist.inspectTranscript(streamDoc('reply:r1:t2'), 'agent-s').signature;
  const s3 = assist.inspectTranscript(streamDoc('reply:r1:t3'), 'agent-s').signature;
  assert.equal(s1, s2, 'the stream does not move the signature');
  assert.equal(s2, s3);
  assert.equal(s1, 'rows:2:streaming');
  // The count is real (two messages), only the tail key is the placeholder.
  assert.ok(s1.startsWith('rows:2:'));

  // The reply is finished: the same rows, the last one no longer streaming and with its own key.
  const done = page({ rows: [rowEl({ role: 'user', key: 'u-1' }),
    rowEl({ role: 'assistant', key: 'reply:r1:done', streaming: false, text: '部分 完整的回复' })] }).doc;
  const sDone = assist.inspectTranscript(done, 'agent-s').signature;
  assert.equal(sDone, 'rows:2:reply:r1:done', 'the real key is back once the reply is done');
  assert.notEqual(sDone, s1, 'finishing is one new state');
});

// ---- 3b) that one transition must not re-render a strip that is already showing -------------
// renderBar skips a re-render while the signature is unchanged; a change of the tail key is exactly
// one render. This models the guard: barSignature vs the computed signature.
test('finishing a reply triggers exactly one render, not a blink', () => {
  const streamingDoc = page({ rows: [rowEl({ role: 'user', key: 'u-1' }),
    rowEl({ role: 'assistant', key: 'reply:r2:t1', streaming: true })] }).doc;
  const doneDoc = page({ rows: [rowEl({ role: 'user', key: 'u-1' }),
    rowEl({ role: 'assistant', key: 'reply:r2:done', streaming: false })] }).doc;

  // The strip is already visible on the streaming state.
  let barSignature = assist.inspectTranscript(streamingDoc, 'agent-r').signature;
  const renders = [];
  const render = (doc, visible) => {
    const sig = assist.inspectTranscript(doc, 'agent-r').signature;
    if (visible && sig === barSignature) return 'skipped';   // the guard in renderBar
    barSignature = sig;
    renders.push(sig);
    return 'rendered';
  };
  // Repeated streaming samples: no extra render.
  for (let i = 0; i < 5; i++) assert.equal(render(streamingDoc, true), 'skipped');
  // The reply finishes: one render, then quiet.
  assert.equal(render(doneDoc, true), 'rendered');
  assert.equal(render(doneDoc, true), 'skipped');
  assert.equal(renders.length, 1, 'exactly one re-render when the reply lands');
});
