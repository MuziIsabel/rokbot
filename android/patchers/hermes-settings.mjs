// In-place RokBot rebrand of the React Native settings sheet inside the pinned
// Hermes (HBC v98) bundle of the official Android 1.26.0 (3212) build.
//
// Every edit keeps the file layout byte-for-byte identical in size: no string,
// function or literal is added, so all absolute offsets used by the pinned
// gateway-template recipe (bodyOffset, bodyLengthOffset, tail-patched
// functions) stay valid. Each edit first verifies the exact original bytes and
// is skipped entirely (fail closed) when anything differs.
//
// Edits (offsets are relative to the start of each function's bytecode):
//   SettingsSheet +2993  LoadConstNull r10; JmpLong -> +3689; AsyncBreakCheck
//                        Skips the "Help Center / Privacy Policy / Terms of
//                        Service / Grok Bot Terms" link group and its
//                        "Teams, Enterprise or other plan" footer note; the
//                        group child becomes null.
//   SettingsSheet +3724  JmpTrue r32 -> JmpTrue r31
//                        r32 is the feedbackKillSwitch gate, r31 is i18n._
//                        (always a function), so "Send Feedback" is never built.
//   AboutBlock    +1194  JStrictEqual r43,r1 -> JStrictEqual r43,r43
//                        Never renders the Expo OTA "Update <id>" note (Expo
//                        updates are disabled by suppressExpoUpdates anyway),
//                        which frees that note's literal bytes.
//   literal value buffer  AboutBlock title {size:'title', weight:'regular',
//                        color:'primary', children:'Grok Bot'} is rewritten in
//                        place to children:<string #6YgCQb>, using the 6 freed
//                        bytes for the LongString encoding.
//   string table          '6YgCQb' (only referenced by the skipped footer note)
//                        is pointed at the existing "rokbot" bytes inside
//                        "grokbot://mcp/oauth/callback"; string storage is not
//                        modified.
// The Hermes footer SHA-1 is recomputed afterwards.
import crypto from 'node:crypto';

const HBC_MAGIC = 0x1f1903c103bc1fc6n;
const HBC_VERSION = 98;
const HEADER_SIZE = 128;

const OP = {
  LoadConstNull: 148,
  JmpLong: 175,
  JmpTrue: 176,
  JStrictEqual: 211,
  AsyncBreakCheck: 126,
  NewObjectWithBufferLong: 2,
};

const BRAND_NAME = 'rokbot';
const DONOR_STRING = '6YgCQb';

const align4 = n => (n + 3) & ~3;

function parseLayout(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_SIZE + 20) return null;
  if (buf.readBigUInt64LE(0) !== HBC_MAGIC || buf.readUInt32LE(8) !== HBC_VERSION) return null;
  const u32 = off => buf.readUInt32LE(off);
  const h = {
    fileLength: u32(32),
    functionCount: u32(40),
    stringKindCount: u32(44),
    identifierCount: u32(48),
    stringCount: u32(52),
    overflowStringCount: u32(56),
    stringStorageSize: u32(60),
    literalValueBufferSize: u32(80),
  };
  if (h.fileLength !== buf.length) return null;
  let p = HEADER_SIZE;
  const fhOff = p; p = align4(p + 12 * h.functionCount);
  const skOff = p; p = align4(p + 4 * h.stringKindCount);
  p = align4(p + 4 * h.identifierCount);
  const stOff = p; p = align4(p + 4 * h.stringCount);
  const ovOff = p; p = align4(p + 8 * h.overflowStringCount);
  const ssOff = p; p = align4(p + h.stringStorageSize);
  const lvOff = p;
  if (lvOff + h.literalValueBufferSize > buf.length) return null;
  return { ...h, fhOff, skOff, stOff, ovOff, ssOff, lvOff };
}

function stringEntry(buf, L, id) {
  const w = buf.readUInt32LE(L.stOff + 4 * id);
  let utf16 = w & 1;
  let offset = (w >>> 1) & 0x7fffff;
  let length = w >>> 24;
  if (length === 255) {
    const o = L.ovOff + 8 * offset;
    offset = buf.readUInt32LE(o);
    length = buf.readUInt32LE(o + 4);
  }
  return { utf16, offset, length };
}

function stringText(buf, L, id) {
  const e = stringEntry(buf, L, id);
  const start = L.ssOff + e.offset;
  return e.utf16
    ? buf.toString('utf16le', start, start + 2 * e.length)
    : buf.toString('latin1', start, start + e.length);
}

function findStringIds(buf, L, wanted) {
  const want = new Map([...wanted].map(s => [s, []]));
  const lengths = new Set([...wanted].map(s => s.length));
  for (let id = 0; id < L.stringCount; id++) {
    const e = stringEntry(buf, L, id);
    if (e.utf16 || !lengths.has(e.length)) continue;
    const text = stringText(buf, L, id);
    if (want.has(text)) want.get(text).push(id);
  }
  return want;
}

function stringIsPlain(buf, L, id) {
  // StringKind entries: bit 31 = Identifier, low 31 bits = run length.
  let base = 0;
  for (let i = 0; i < L.stringKindCount; i++) {
    const w = buf.readUInt32LE(L.skOff + 4 * i);
    const count = w & 0x7fffffff;
    if (id < base + count) return (w >>> 31) === 0;
    base += count;
  }
  return false;
}

function functionInfo(buf, L, index) {
  const a = L.fhOff + 12 * index;
  const w1 = buf.readUInt32LE(a);
  const w2 = buf.readUInt32LE(a + 4);
  const flags = buf[a + 11];
  if (flags & 0x20) {
    const large = ((w1 & 0xffffff) | (((w2 >>> 14) & 0xff) << 24)) >>> 0;
    return {
      offset: buf.readUInt32LE(large),
      size: buf.readUInt32LE(large + 12),
      name: buf.readUInt32LE(large + 16),
    };
  }
  return { offset: w1 & 0x1ffffff, size: w2 & 0x3fff, name: (w2 >>> 14) & 0xff };
}

function findFunctions(buf, L, nameIds) {
  const found = new Map();
  for (let i = 0; i < L.functionCount; i++) {
    const f = functionInfo(buf, L, i);
    if (nameIds.has(f.name)) {
      const key = nameIds.get(f.name);
      if (!found.has(key)) found.set(key, []);
      found.get(key).push({ index: i, ...f });
    }
  }
  return found;
}

const hex = s => Buffer.from(s.replace(/\s+/g, ''), 'hex');

function u16le(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }
function u32le(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function i32le(n) { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; }

const SETTINGS_PROFILES = {
  4376: {
    version: '1.26',
    aboutSize: 1840,
    aboutOtaDisp: 0x47,
    showsDebugAt: 453,
    accountArrAt: 1254,
    accountArrCount: 5,
    accountRegs: [[14, 0], [36, 1], [35, 2], [34, 3], [28, 4]],
    accountNewRegs: [[14, 0], [35, 1], [34, 2], [28, 3], [28, 3]],
    usageMemoAt: 1175,
    usageMemoSlot: 19,
    usageMovAt: 1212,
    usageMovReg: 36,
    appearanceMemoAt: 2429,
    appearanceMemoSlot: 60,
    languageMemoAt: 2688,
    languageMemoSlot: 71,
    prefsArrAt: 2857,
    linkStart: 2993,
    linkMov: 3686,
    deadBlock: 3001,
    deadBlockEnd: 3689,
    linkMemoReg: 0x4f,
    feedbackMemo: 3689,
    feedbackMemoSlot: 0x67,
    feedbackJmp: 3724,
    feedbackJmpDisp: 0x5f,
    fbNull: 3722,
    insetGroupAt: 3740,
    rcInsetGroup: 46,
    insetRowAt: 3757,
    rcInsetRow: 52,
    fbNewObj: 3773,
    fbCall2: 3783,
    fbBack: 3788,
    menuTail: 3778,
    menuTailEnd: 3788,
    onPressClo: 3792,
    onPressIdxAt: 3795,
    fbCall3At: 3803,
    menuToRows: 3809,
    memoStoreAt: 3819,
    groupMovAt: 3847,
    jsxsAt: 4171,
    rcJsxs: 45,
    jsxsEnvSlot: 42,
    sheetArrAt: 4212,
    sheetChild12At: 4264,
    rcCharCode: 45,
    rcSlice: 45,
    rcPush: 45,
    rcString: 52,
    rcFromCharCode: 46,
    // +3689..+3721 memo check and +3722..+3772 pre-row instructions
    memoCheckHex: '5e 09 07 67 d5 1d 09 1f 5e 09 07 68 d5 15 09 16 5e 09 07 69 d5 0d 09 03 5e 09 07 6a af 85 00 00 00',
    preRowHex: '94 13 b0 5f 13 3b 24 06 2a 44 22 24 21 b6 3b 23 06 14 45 21 23 2e e6 92 01 20 46 0f 06 fd 44 25 24 21 b6 45 24 23 34 49 9c',
  },
  4364: {
    version: '1.27',
    aboutSize: 1844,
    aboutOtaDisp: 0x4b,
    showsDebugAt: 453,
    accountArrAt: 1222,
    accountArrCount: 4,
    accountRegs: [[14, 0], [35, 1], [34, 2], [28, 3]],
    accountNewRegs: [[14, 0], [34, 1], [28, 2], [28, 2]],
    usageMemoAt: 1149,
    usageMemoSlot: 19,
    usageMovAt: 1176,
    usageMovReg: 35,
    appearanceMemoAt: 2401,
    appearanceMemoSlot: 59,
    languageMemoAt: 2660,
    languageMemoSlot: 70,
    prefsArrAt: 2833,
    linkStart: 2969,
    linkMov: 3662,
    deadBlock: 2977,
    deadBlockEnd: 3665,
    linkMemoReg: 0x4e,
    feedbackMemo: 3665,
    feedbackMemoSlot: 0x66,
    feedbackJmp: 3700,
    feedbackJmpDisp: 0x63,
    fbNull: 3698,
    insetGroupAt: 3716,
    rcInsetGroup: 45,
    insetRowAt: 3737,
    rcInsetRow: 51,
    fbNewObj: 3753,
    fbCall2: 3763,
    fbBack: 3768,
    menuTail: 3758,
    menuTailEnd: 3768,
    onPressClo: 3772,
    onPressIdxAt: 3775,
    fbCall3At: 3783,
    menuToRows: 3789,
    memoStoreAt: 3799,
    groupMovAt: 3827,
    jsxsAt: 4159,
    rcJsxs: 44,
    jsxsEnvSlot: 41,
    sheetArrAt: 4200,
    sheetChild12At: 4252,
    rcCharCode: 44,
    rcSlice: 44,
    rcPush: 44,
    rcString: 51,
    rcFromCharCode: 45,
    memoCheckHex: '5e 09 07 66 d5 1d 09 1f 5e 09 07 67 d5 15 09 16 5e 09 07 68 d5 0d 09 03 5e 09 07 69 af 89 00 00 00',
    preRowHex: '94 13 b0 63 13 3b 24 06 29 44 22 24 21 b5 3b 23 06 14 45 21 23 2d 3b 90 02 20 db 0f 00 00 b3 06 01 00 44 25 24 21 b5 45 24 23 33 1c 79',
  },
};

function findShapeByKeys(buf, L, expectedKeys) {
  const shapeCount = buf.readUInt32LE(88);
  const target = expectedKeys.join();
  const hits = [];
  for (let idx = 0; idx < shapeCount; idx++) {
    const keys = shapeKeys(buf, L, idx);
    if (keys && keys.join() === target) hits.push(idx);
  }
  return hits.length === 1 ? hits[0] : null;
}

function findIdLiteralOffset(buf, L, strId) {
  const pat = Buffer.concat([Buffer.from([0x41]), u32le(strId)]);
  const lv = buf.subarray(L.lvOff, L.lvOff + L.literalValueBufferSize);
  const first = lv.indexOf(pat);
  if (first < 0) return null;
  if (lv.indexOf(pat, first + 1) >= 0) return null;
  return first;
}

/**
 * Applies the settings-sheet rebrand to one HBC v98 buffer. Returns
 * { buffer, applied, reason, edits }. The input buffer is never mutated.
 */
export function applySettingsRebrand(hbcBuffer) {
  const skip = reason => ({ buffer: hbcBuffer, applied: false, reason, edits: [] });
  const L = parseLayout(hbcBuffer);
  if (!L) return skip('not a Hermes v98 bytecode file');
  const buf = Buffer.from(hbcBuffer);

  const wanted = new Set([
    'SettingsSheet', 'AboutBlock', 'title', 'regular', 'primary', 'Grok Bot', 'vXOMpL',
    '_', DONOR_STRING, 'grokbot://mcp/oauth/callback',
  ]);
  const ids = findStringIds(buf, L, wanted);
  const one = name => (ids.get(name).length === 1 ? ids.get(name)[0] : null);
  const sid = Object.fromEntries([...wanted].map(n => [n, one(n)]));
  for (const [name, id] of Object.entries(sid)) {
    if (id === null) return skip(`string "${name}" not found exactly once`);
  }
  if (sid._ >= 256) return skip('string "_" needs a long index');

  const fns = findFunctions(buf, L, new Map([[sid.SettingsSheet, 'SettingsSheet'], [sid.AboutBlock, 'AboutBlock']]));
  const settingsList = fns.get('SettingsSheet') || [];
  const aboutList = fns.get('AboutBlock') || [];
  if (settingsList.length !== 1 || aboutList.length !== 1) return skip('SettingsSheet/AboutBlock not found exactly once');
  const settings = settingsList[0];
  const about = aboutList[0];
  const P = SETTINGS_PROFILES[settings.size];
  if (!P || about.size !== P.aboutSize) return skip('unexpected SettingsSheet/AboutBlock bytecode size');

  const expectAt = (abs, bytes) => buf.subarray(abs, abs + bytes.length).equals(bytes);
  const S = rel => settings.offset + rel;
  const A = rel => about.offset + rel;

  // --- SettingsSheet anchors -------------------------------------------------
  const settingsChecks = [
    [S(73), Buffer.from([0x44, 0x1f, 0x05, 0x05, sid._])],
    [S(P.linkStart), hex(`5e 09 07 ${P.linkMemoReg.toString(16).padStart(2, '0')} d5 0a 09 1f`)],
    [S(P.linkMov), hex('10 0a 09')],
    [S(P.feedbackMemo), hex(`5e 09 07 ${P.feedbackMemoSlot.toString(16).padStart(2, '0')}`)],
    [S(P.feedbackJmp), Buffer.from([OP.JmpTrue, P.feedbackJmpDisp, 0x20])],
    [S(P.sheetChild12At), hex('5a 14 0a 0c')],
  ];
  for (const [abs, bytes] of settingsChecks) {
    if (!expectAt(abs, bytes)) return skip(`SettingsSheet bytes differ at +${abs - settings.offset}`);
  }

  // --- AboutBlock anchors ----------------------------------------------------
  // +1011 NewObjectWithBufferLong r26, shape, valoff  -> SandText {size,weight,color,children:'Grok Bot'}
  // +1192 LoadConstNull r27 ; +1194 JStrictEqual +disp, r43, r1 (skip OTA note when r43 === undefined)
  // +1226 NewObjectWithBufferLong r41, shape, valoff2 -> {id:'vXOMpL', values}
  if (buf[A(1011)] !== OP.NewObjectWithBufferLong || buf[A(1012)] !== 26) return skip('AboutBlock title literal not found');
  if (buf[A(1226)] !== OP.NewObjectWithBufferLong || buf[A(1227)] !== 41) return skip('AboutBlock OTA literal not found');
  if (!expectAt(A(1192), Buffer.from([0x94, 0x1b, 0xd3, P.aboutOtaDisp, 0x2b, 0x01]))) return skip('AboutBlock OTA branch differs');
  const titleValOff = buf.readUInt32LE(A(1017));
  const otaValOff = buf.readUInt32LE(A(1232));

  const titleOld = Buffer.concat([
    Buffer.from([0x54]), u16le(sid.title), u16le(sid.regular), u16le(sid.primary), u16le(sid['Grok Bot']),
  ]);
  const otaOldHead = Buffer.concat([Buffer.from([0x41]), u32le(sid.vXOMpL)]);
  if (!expectAt(L.lvOff + titleValOff, titleOld)) return skip('AboutBlock title literal content differs');
  if (!expectAt(L.lvOff + otaValOff, otaOldHead)) return skip('AboutBlock OTA literal content differs');

  let titleTargetOff = titleValOff;
  let updateTitleLitPtr = false;
  if (otaValOff !== titleValOff + 9) {
    // When the OTA literal is no longer adjacent in the literal value buffer (1.27+),
    // reuse three consecutive dead 5-byte {id: ...} literals (15 bytes >= 12) from the skipped link group.
    const idShape = findShapeByKeys(buf, L, ['id']);
    if (idShape === null) return skip('{id} shape not found');
    const deadLitOff = buf.readUInt32LE(S(P.linkStart + 14 + 6));
    const expectedDead = [P.linkStart + 14, P.linkStart + 60, P.linkStart + 184];
    for (let k = 0; k < expectedDead.length; k++) {
      const insAt = S(expectedDead[k]);
      if (!expectAt(insAt, ins(OP.NewObjectWithBufferLong, 9, u32le(idShape), u32le(deadLitOff + 5 * k)))) {
        return skip('AboutBlock literals are not adjacent and dead link-group literals differ');
      }
    }
    if (!expectAt(L.lvOff + deadLitOff, Buffer.concat([Buffer.from([0x41]), u32le(sid[DONOR_STRING])]))) {
      return skip('dead link-group donor literal differs');
    }
    titleTargetOff = deadLitOff;
    updateTitleLitPtr = true;
  }

  // --- donor string -> existing "rokbot" bytes ---------------------------------
  const donor = sid[DONOR_STRING];
  if (!stringIsPlain(buf, L, donor)) return skip('donor string is an identifier');
  const donorWord = buf.readUInt32LE(L.stOff + 4 * donor);
  if ((donorWord & 1) !== 0) return skip('donor string is UTF-16');
  const donorOverflow = (donorWord >>> 24) === 255 ? ((donorWord >>> 1) & 0x7fffff) : null;
  const host = stringEntry(buf, L, sid['grokbot://mcp/oauth/callback']);
  const brandOffset = host.offset + 'grokbot://mcp/oauth/callback'.indexOf(BRAND_NAME);
  if (host.utf16 || brandOffset >= 1 << 23) return skip('brand bytes are not addressable');
  if (!expectAt(L.ssOff + brandOffset, Buffer.from(BRAND_NAME, 'latin1'))) return skip('brand bytes not found');

  // --- apply -------------------------------------------------------------------
  const edits = [];
  const write = (label, abs, bytes) => {
    bytes.copy(buf, abs);
    edits.push(label);
  };
  write('settings: skip Help/Privacy/Terms/Grok Bot Terms group and plan footer note', S(P.linkStart), Buffer.concat([
    Buffer.from([OP.LoadConstNull, 10, OP.JmpLong]), i32le(P.feedbackMemo - (P.linkStart + 2)), Buffer.from([OP.AsyncBreakCheck]),
  ]));
  write('settings: skip Send Feedback group', S(P.feedbackJmp), Buffer.from([OP.JmpTrue, P.feedbackJmpDisp, 31]));
  write('about: never render Expo OTA update note', A(1194), Buffer.from([OP.JStrictEqual, P.aboutOtaDisp, 43, 43]));
  write('about: title literal children -> rokbot', L.lvOff + titleTargetOff, Buffer.concat([
    Buffer.from([0x53]), u16le(sid.title), u16le(sid.regular), u16le(sid.primary), Buffer.from([0x41]), u32le(donor),
  ]));
  if (updateTitleLitPtr) {
    write('about: point title literal at dead link-group literal', A(1017), u32le(titleTargetOff));
  }
  if (donorOverflow !== null) {
    write('strings: 6YgCQb -> rokbot', L.ovOff + 8 * donorOverflow, Buffer.concat([u32le(brandOffset), u32le(BRAND_NAME.length)]));
  } else {
    write('strings: 6YgCQb -> rokbot', L.stOff + 4 * donor, u32le(((BRAND_NAME.length << 24) | (brandOffset << 1)) >>> 0));
  }

  const sha1 = crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest();
  sha1.copy(buf, buf.length - 20);
  return { buffer: buf, applied: true, reason: 'SettingsSheet/AboutBlock rebranded in place', edits };
}

// ---------------------------------------------------------------------------
// rokbot.3: "Connection & Diagnostics" settings row, no bug button, list sort.
//
// Applied on top of applySettingsRebrand() output (and therefore on top of the
// pinned recipe, which forced BuildChannel.showsDebugTools() to true and gave
// the header bug button the "连接服务端 / Connect to Host" label). Same rules:
// in place, size preserving, original bytes verified first, fail closed.
//
//   SettingsSheet +453  LoadConstTrue r14 x2 (recipe) -> LoadConstFalse r14 x2
//                       The header action array stays undefined: no bug button.
//   SettingsSheet +3724 JmpTrue r31 (rebrand) -> JmpTrue r19 (null from +3722)
//                       The former "Send Feedback" InsetGroup is built again;
//                       it now holds the Connection & Diagnostics nav row.
//   SettingsSheet +3773 NewObjectWithBufferLong/Call2 (i18n "Send Feedback")
//                       -> JmpLong into the link-group block that the rebrand
//                       already skips (+3001..+3688, never executed). There the
//                       label is built and control jumps back to +3788:
//                         t = i18n._({id:'exyUec'})   // "Connection" / "连接" / ...
//                         t.charCodeAt(0) is 连 or 連 -> String.fromCharCode(
//                           连,接,与) + String.fromCharCode(诊,断) = "连接与诊断"
//                         otherwise -> t + " " + "&" + " " + "Diagnostics"
//                       Scratch registers r0 (numbers only), r9, r19, r40 are
//                       rewritten before their next read; r41+ is the frame's
//                       outgoing-call area and is never used. Property caches
//                       reuse slots of unrelated module objects
//                       (a cache hit needs the same hidden class, so no
//                       cross-talk is possible). The native companion opens its
//                       connection page for these labels.
//   onPress (/settings/feedback) -> LoadConstUndefined r0; Ret r0 (no-op); the
//                       companion consumes the tap before RN would see it.
//   identifier            'feedbackKillSwitch' -> "lastMessageAt": its overflow
//                       entry is re-pointed at the first 13 bytes of
//                       "lastMessageAtMs" and its identifier hash updated
//                       (Jenkins, as hermesc writes it). Every use of that
//                       identifier (the flag's definition and its three readers)
//                       goes through the same string id, so the rename is
//                       semantics-preserving; it frees a property-name
//                       identifier spelling "lastMessageAt" for the list sort.
//                       (Property names must be identifiers: a re-pointed plain
//                       string does not resolve as a property key at runtime.)
//
// List sort ("sort by last message", applied on device when the user turns the
// bell on; see listSortEdits / HermesPatcher.applyListSortEdits):
//   recencyOf +10  JStrictEqual 'activity', mode -> always take the activity branch
//   recencyOf +131 GetByIdLong 'localActivityAt' -> 'lastMessageAt'
//   recencyOf +147 GetById 'lastActivityAt' -> LoadConstZero r3 x3
//   => recency = max(lastMessageAt ?? 0, 0, createdAt). Box roster rows keep the
//      Host's summary fields, and Host >= a33d5dc stamps lastMessageAt (newest
//      chat message) on listAgents and on agent events.
//   rokbot.4 replaces these three edits by one rewrite of recencyOf and adds the
//   three titled groups (see listGroupEdits below).

const CONNECTION_LABEL_ZH = '连接与诊断';
const CONNECTION_LABEL_EN_SUFFIX = ' & Diagnostics';
const LIST_SORT_FIELD = 'lastMessageAt';
const DONOR_TEXT = 'feedbackKillSwitch';

/** Hermes identifier hash (JenkinsHash.h updateJenkinsHash over UTF-16 units, no finalizer). */
export function hermesIdentifierHash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) {
    h = (h + text.charCodeAt(i)) >>> 0;
    h = (h + ((h << 10) >>> 0)) >>> 0;
    h = (h ^ (h >>> 6)) >>> 0;
  }
  return h;
}

function identifierHashOffset(buf, L, id) {
  // Identifier hashes follow the string kinds, one u32 per identifier in string id order.
  let base = 0, ordinal = 0;
  for (let i = 0; i < L.stringKindCount; i++) {
    const w = buf.readUInt32LE(L.skOff + 4 * i);
    const count = w & 0x7fffffff;
    const ident = (w >>> 31) === 1;
    if (id < base + count) return ident ? align4(L.skOff + 4 * L.stringKindCount) + 4 * (ordinal + (id - base)) : null;
    if (ident) ordinal += count;
    base += count;
  }
  return null;
}

const OPX = {
  ...OP,
  LoadConstTrue: 149,
  LoadConstFalse: 150,
  LoadConstUndefined: 147,
  LoadConstZero: 151,
  LoadConstInt: 140,
  LoadConstString: 144,
  LoadConstStringLongIndex: 145,
  GetGlobalObject: 61,
  GetByIdShort: 68,
  GetById: 69,
  GetByIdLong: 70,
  TryGetById: 72,
  Call2: 110,
  Call3: 111,
  Call4: 112,
  Add: 30,
  Ret: 118,
  Mov: 16,
};

function ins(op, ...parts) {
  return Buffer.concat([Buffer.from([op]), ...parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from([p])))]);
}

function findUniqueFunction(buf, L, name, sizes) {
  const ids = findStringIds(buf, L, new Set([name])).get(name);
  if (ids.length !== 1) return null;
  const list = findFunctions(buf, L, new Map([[ids[0], name]])).get(name) || [];
  if (list.length !== 1) return null;
  if (sizes !== undefined && sizes !== null) {
    const allowed = Array.isArray(sizes) || sizes instanceof Set ? new Set(sizes) : new Set([sizes]);
    if (!allowed.has(list[0].size)) return null;
  }
  return list[0];
}

function overflowIndex(buf, L, id) {
  const w = buf.readUInt32LE(L.stOff + 4 * id);
  return (w >>> 24) === 255 ? (w >>> 1) & 0x7fffff : null;
}

/** Locates the anchors shared by applyConnectionEntry and listSortEdits. */
function connectionAnchors(buf, L, donorText = DONOR_TEXT) {
  const wanted = new Set([
    'SettingsSheet', 'onPress', '/settings/feedback', donorText, 'lastMessageAtMs', 'exyUec', 'charCodeAt', 'String',
    'fromCharCode', ' ', '&', 'Diagnostics', 'localActivityAt', 'lastActivityAt', 'activity', 'push',
  ]);
  const ids = findStringIds(buf, L, wanted);
  const sid = {};
  for (const name of wanted) {
    if (ids.get(name).length !== 1) return { error: `string "${name}" not found exactly once` };
    sid[name] = ids.get(name)[0];
  }
  sid.donor = sid[donorText];
  const settings = findUniqueFunction(buf, L, 'SettingsSheet', Object.keys(SETTINGS_PROFILES).map(Number));
  if (!settings) return { error: 'SettingsSheet not found exactly once' };
  const recency = findUniqueFunction(buf, L, 'recencyOf', 174);
  if (!recency) return { error: 'recencyOf not found exactly once' };
  return { sid, settings, recency, profile: SETTINGS_PROFILES[settings.size] };
}

/**
 * Turns the (rebranded) settings sheet's bug button into a regular
 * "Connection & Diagnostics" row. Input must be applySettingsRebrand() output.
 * Returns { buffer, applied, reason, edits }; the input is never mutated.
 */
export function applyConnectionEntry(hbcBuffer) {
  const skip = reason => ({ buffer: hbcBuffer, applied: false, reason, edits: [] });
  const L = parseLayout(hbcBuffer);
  if (!L) return skip('not a Hermes v98 bytecode file');
  const buf = Buffer.from(hbcBuffer);
  const anchors = connectionAnchors(buf, L);
  if (anchors.error) return skip(anchors.error);
  const { sid, settings, profile: P } = anchors;
  const S = rel => settings.offset + rel;
  const expectAt = (abs, bytes) => buf.subarray(abs, abs + bytes.length).equals(bytes);

  const idShape = findShapeByKeys(buf, L, ['id']);
  if (idShape === null) return skip('{id} shape not found');
  const exyLiteral = findIdLiteralOffset(buf, L, sid.exyUec);
  if (exyLiteral === null) return skip('{id:exyUec} literal not found');
  if (sid.push >= 256) return skip('string "push" needs a long index');

  // SettingsSheet anchors (after recipe + rebrand).
  const linkJumpBytes = ins(OPX.JmpLong, i32le(P.feedbackMemo - (P.linkStart + 2)));
  const checks = [
    // +447 GetById r5, r14, ..., 'showsDebugTools'; +453 recipe: LoadConstTrue r14 x2; +457 LoadConstUndefined r5; +459 JmpFalse
    [P.showsDebugAt, hex('95 0e 95 0e 93 05 b2 55 0e')],
    // rebrand: LoadConstNull r10; JmpLong -> feedbackMemo; AsyncBreakCheck -> dead block
    [P.linkStart, Buffer.concat([Buffer.from([OP.LoadConstNull, 10]), linkJumpBytes, Buffer.from([OP.AsyncBreakCheck])])],
    // LoadConstNull r19; rebrand JmpTrue +disp, r31
    [P.fbNull, Buffer.from([OP.LoadConstNull, 19, OP.JmpTrue, P.feedbackJmpDisp, 31])],
    // NewObjectWithBufferLong r39, idShape, <Send Feedback>; Call2 r39, r31, r1, r39; PutOwnBySlotIdx r35, r39, 0
    [P.fbNewObj, ins(OPX.NewObjectWithBufferLong, 39, u32le(idShape))],
    [P.fbCall2, hex('6e 27 1f 01 27 52 23 27 00')],
    // CreateClosureLongIndex r38, r38, <onPress>
    [P.onPressClo, hex('85 26 26')],
    // GetByIdShort r19, r18, rcJsxs, 'jsxs' | GetById r33, r35, rcInsetGroup, 'InsetGroup' | GetById r36, r35, rcInsetRow, 'InsetGroupNavRow'
    [P.jsxsAt, Buffer.from([0x44, 0x13, 0x12, P.rcJsxs])],
    [P.insetGroupAt, Buffer.from([0x45, 0x21, 0x23, P.rcInsetGroup])],
    [P.insetRowAt, Buffer.from([0x45, 0x24, 0x23, P.rcInsetRow])],
  ];
  for (const [rel, bytes] of checks) {
    if (!expectAt(S(rel), bytes)) return skip(`SettingsSheet bytes differ at +${rel}`);
  }
  // The row's onPress closure must be the one pushing '/settings/feedback'.
  const onPressIndex = buf.readUInt32LE(S(P.onPressIdxAt));
  const onPress = functionInfo(buf, L, onPressIndex);
  if (onPress.name !== sid.onPress || onPress.size !== 25) return skip('feedback onPress not found');
  // GetParentEnvironment r0,0; LoadFromEnvironment r2,r0,0; GetByIdShort r1,r2,0,'push';
  // LoadConstStringLongIndex r0,'/settings/feedback'; Call2 r0,r1,r2,r0; Ret r0
  const onPressBody = Buffer.concat([
    hex('34 00 00 3b 02 00 00 44 01 02 00'), Buffer.from([sid.push]),
    ins(OPX.LoadConstStringLongIndex, 0, u32le(sid['/settings/feedback'])),
    hex('6e 00 01 02 00 76 00'),
  ]);
  if (!expectAt(onPress.offset, onPressBody)) return skip('feedback onPress body differs');
  // Donor: identifier 'feedbackKillSwitch' (overflow entry) -> "lastMessageAt" + its hash.
  const donorIdx = overflowIndex(buf, L, sid.donor);
  const hostIdx = overflowIndex(buf, L, sid.lastMessageAtMs);
  if (donorIdx === null || hostIdx === null) return skip('donor strings are not overflow entries');
  if (stringIsPlain(buf, L, sid.donor)) return skip('donor string is not an identifier');
  const hashOff = identifierHashOffset(buf, L, sid.donor);
  if (hashOff === null || buf.readUInt32LE(hashOff) !== hermesIdentifierHash(DONOR_TEXT)) return skip('donor identifier hash differs');
  if (findStringIds(buf, L, new Set([LIST_SORT_FIELD])).get(LIST_SORT_FIELD).length !== 0) return skip('"lastMessageAt" already exists');
  const hostOff = buf.readUInt32LE(L.ovOff + 8 * hostIdx);
  if (!expectAt(L.ssOff + hostOff, Buffer.from('lastMessageAtMs', 'latin1'))) return skip('lastMessageAtMs bytes not found');
  if ((buf.readUInt32LE(L.stOff + 4 * sid.donor) & 1) !== 0) return skip('donor string is UTF-16');
  for (const name of [' ', '&', 'Diagnostics', 'fromCharCode']) {
    if (sid[name] >= 65536) return skip(`string "${name}" needs a long index`);
  }
  if (sid.charCodeAt >= 256 || sid.String >= 65536) return skip('charCodeAt/String ids out of range');

  // --- label builder placed in the dead link-group block ---------------------
  const D = P.deadBlock;
  const BACK = P.fbBack;
  const code = [];
  let pos = D;
  const emit = b => { code.push(b); pos += b.length; };
  const jmpLongTo = target => ins(OPX.JmpLong, i32le(target - pos));
  // Registers: r39 = label (consumed at fbBack). Scratch only r0 (number register; numbers
  // only), r9, r19 and r40, all overwritten before their next read after fbBack. Registers
  // above r40 are SettingsSheet's outgoing-call area: Call* instructions write the callee
  // frame there, so nothing may be kept in them across a call.
  emit(ins(OPX.NewObjectWithBufferLong, 39, u32le(idShape), u32le(exyLiteral)));
  emit(ins(OPX.Call2, 39, 31, 1, 39));                       // r39 = i18n._({id:'exyUec'})
  emit(ins(OPX.GetByIdShort, 40, 39, P.rcCharCode, sid.charCodeAt));
  emit(ins(OPX.LoadConstZero, 9));
  emit(ins(OPX.Call2, 0, 40, 39, 9));                         // r0 = r39.charCodeAt(0)
  const zhJumps = [];
  emit(ins(OPX.LoadConstInt, 9, i32le(0x8fde))); // 连
  zhJumps.push(pos); emit(ins(OP.JStrictEqual, 0, 0, 9));
  emit(ins(OPX.LoadConstInt, 9, i32le(0x9023))); // 連
  zhJumps.push(pos); emit(ins(OP.JStrictEqual, 0, 0, 9));
  emit(ins(OPX.LoadConstString, 9, u16le(sid[' '])));
  emit(ins(OPX.Add, 39, 39, 9));
  emit(ins(OPX.LoadConstString, 40, u16le(sid['&'])));
  emit(ins(OPX.Add, 39, 39, 40));
  emit(ins(OPX.Add, 39, 39, 9));
  emit(ins(OPX.LoadConstString, 40, u16le(sid.Diagnostics)));
  emit(ins(OPX.Add, 39, 39, 40));                            // "<Connection> & Diagnostics"
  emit(jmpLongTo(BACK));
  const zh = pos;
  emit(ins(OPX.GetGlobalObject, 19));
  emit(ins(OPX.TryGetById, 19, 19, P.rcString, u16le(sid.String)));       // r19 = String
  emit(ins(OPX.GetById, 40, 19, P.rcFromCharCode, u16le(sid.fromCharCode))); // r40 = String.fromCharCode
  emit(ins(OPX.LoadConstInt, 9, i32le(0x8fde)));  // 连
  emit(ins(OPX.LoadConstInt, 0, i32le(0x63a5)));  // 接
  emit(ins(OPX.Call3, 39, 40, 19, 9, 0));
  emit(ins(OPX.LoadConstInt, 9, i32le(0x4e0e)));  // 与
  emit(ins(OPX.LoadConstInt, 0, i32le(0x8bca)));  // 诊
  emit(ins(OPX.Call3, 9, 40, 19, 9, 0));
  emit(ins(OPX.Add, 39, 39, 9));
  emit(ins(OPX.LoadConstInt, 9, i32le(0x65ad)));  // 断
  emit(ins(OPX.Call2, 9, 40, 19, 9));
  emit(ins(OPX.Add, 39, 39, 9));                             // "连接与诊断"
  emit(jmpLongTo(BACK));
  const block = Buffer.concat(code);
  for (const at of zhJumps) block[at - D + 1] = zh - at;
  if (D + block.length > P.deadBlockEnd) return skip('label builder does not fit');

  // --- apply -------------------------------------------------------------------
  const edits = [];
  const write = (label, abs, bytes) => {
    bytes.copy(buf, abs);
    edits.push(label);
  };
  write('settings: no header bug button (showsDebugTools -> false)', S(P.showsDebugAt), hex('96 0e 96 0e'));
  write('settings: build the former feedback group again', S(P.feedbackJmp), Buffer.from([OP.JmpTrue, P.feedbackJmpDisp, 19]));
  // Pad the rest of the dead block with 1-byte AsyncBreakCheck so linear disassemblers stay in sync.
  write('settings: label builder in the dead link-group block', S(D), Buffer.concat([block, Buffer.alloc(P.deadBlockEnd - D - block.length, OP.AsyncBreakCheck)]));
  write('settings: feedback label -> jump to the label builder', S(P.fbNewObj), Buffer.concat([
    ins(OPX.JmpLong, i32le(D - P.fbNewObj)), hex('94 00 94 00 94 00 94 00 94 00'),
  ]));
  write('onPress: /settings/feedback push -> no-op', onPress.offset, Buffer.concat([
    Buffer.from([OPX.LoadConstUndefined, 0, OPX.Ret, 0]), Buffer.alloc(onPress.size - 4, OP.AsyncBreakCheck),
  ]));
  write('identifiers: feedbackKillSwitch -> lastMessageAt', L.ovOff + 8 * donorIdx, Buffer.concat([u32le(hostOff), u32le(LIST_SORT_FIELD.length)]));
  write('identifiers: lastMessageAt hash', hashOff, u32le(hermesIdentifierHash(LIST_SORT_FIELD)));

  const sha1 = crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest();
  sha1.copy(buf, buf.length - 20);
  return { buffer: buf, applied: true, reason: 'Connection & Diagnostics row in place of the bug button', edits };
}

// ---------------------------------------------------------------------------
// rokbot.6: one rokbot section right under the account card (rokbot.7: + Input Suggestions,
// rokbot.8: + Data Migration — the official "Data" message + 迁移 / " Migration"; the English words
// come from bundle strings via slice() to fit the 688-byte block).
//
// rokbot.3 gave the former "Send Feedback" InsetGroup one row, "Connection & Diagnostics";
// rokbot.5 turned it into a titled section (+ model settings, software update) near the bottom of
// the sheet. rokbot.6 rebuilt that section as the first group after the account card and moved
// the official rows RokBot cares about into it, so nothing is listed twice. rokbot.7 adds the
// native Input Suggestions page as a first-level row:
//
//   [account card]                     (official AccountRow; the official Usage row moved out)
//   rokbot                             <- InsetGroup header (the rebrand's "rokbot" string)
//     Bot 图标样式 / Bot Icon Style     native AvatarStyleActivity
//     外观 / Appearance  <value>        official row element (memo slot 60), moved here
//     语言 / Language    <value>        official row element (memo slot 71), moved here
//     用量 / Usage                      official UsageGroup element (memo slot 19), moved here
//     模型配置 / Model Settings         native ModelsActivity
//     输入建议 / Input Suggestions      native SuggestionsSettingsActivity
//     数据迁移 / Data Migration         native MigrateActivity (rokbot.8; was a row of 连接与诊断)
//     连接与诊断 / <Connection> & Diagnostics   native PairingActivity (rokbot.3 label)
//     应用更新 / App Updates            native UpdateActivity
//   [official groups: Connect apps, Bot, Notifications + Haptics, ..., Sign out, About]
//
// Edits (SettingsSheet, size preserving, every original byte checked first, fail closed):
//   +1254  account group: NewArray r27, 5 -> 4; children [AccountRow, Manage, Passkeys, Vault]
//          (the official Usage element is no longer listed there; the 4th write is repeated).
//   +2857  settings group: NewArray r35, 6 -> 4; [Notifications, Sound, Haptics, DataSharing]
//          (Appearance and Language are no longer listed there).
//   +3689..+3721  the memo check of the group (never reused: the section is rebuilt on every
//          render, so the moved official rows always show their current value) becomes the
//          prologue P: r39 = i18n._({id:'exyUec'}), r0 = r39.charCodeAt(0), r9 = 连; it falls through to
//          +3722 (nothing in +3722..+3773 touches r0, r9, r39 or r40).
//   +3001..+3688 (the dead link-group block; rokbot.3 label builder + rokbot.5 rows) one program:
//          A (+3001, from +3773): zh when r0 is 连/連. r39 = 连接与诊断 or
//            "<Connection> & Diagnostics"; r34 = an 8-slot spec array with the native labels at
//            their final positions (String.fromCharCode chunks, words that already are strings of
//            the bundle, and for "Suggestions" the official i18n message 8J32PY); then JmpLong T.
//          B (from +3809): the official elements of this render (memo cache r7) and the
//            connection row go into the spec; a loop turns every string of the spec into an
//            InsetGroupNavRow {label, onPress: the rokbot.3 no-op} and pushes each entry into
//            r40; r19 = jsxs(InsetGroup, {header: 'rokbot', children: r40}); JmpLong +3819.
//   +3778..+3787  T (the padding after +3773): r34[7] = r40 (last label), falls into +3788 where
//          rokbot.3 builds the connection row (r35) with the no-op onPress (r38).
//   +3809  r34[6] = r35; JmpLong -> B.
//   +4224..+4264  sheet children: the rokbot section becomes child #3 (right after the account
//          group, before Intune / migration cards / update row / Connect apps / ...).
// Scratch registers: r0 (numbers), r9, r19, r32, r34, r35, r39, r40 (all written before their
// next read after +3819; r19 is the group, as before). r41+ is the call area. See emitLabel for
// why a 3-code call may only run while r40 is free.
const MENU_BLOCK = 3001;
const MENU_BLOCK_END = 3689;
const MENU_PROLOGUE = 3689;
const MENU_PROLOGUE_END = 3722;
const MENU_TAIL = 3778;
const MENU_TAIL_END = 3788;
export const MENU_LABELS = {
  zh: { avatar: 'Bot 图标样式', models: '模型配置', suggestions: '输入建议', migrate: '数据迁移', update: '应用更新' },
  en: { avatar: 'Bot Icon Style', models: 'Model Settings', suggestions: 'Input Suggestions', migrate: 'Data Migration', update: 'App Updates' },
};
// English labels reuse strings of the bundle (cheaper than char codes); { m } is an official
// i18n message id (en catalog: "Suggestions").
// rokbot.8: { cap, w } is a capital letter string + word.slice(1) (r32 = String.prototype.slice once
// the avatar label is built: 13 bytes instead of 16 per two letters of String.fromCharCode).
const MENU_EN_PIECES = {
  avatar: ['Bot', { s: ' ' }, { s: 'Icon' }, { s: ' ' }, { s: 'Style' }],
  models: [{ cap: 'M', w: 'model' }, { s: ' ' }, { s: 'Settings' }],
  suggestions: [{ cap: 'I', w: 'input' }, { s: ' ' }, { m: '8J32PY' }],
  update: [{ s: 'App' }, { s: ' ' }, { cap: 'U', w: 'updates' }],
};
export const SUGGESTIONS_MESSAGE = { id: '8J32PY', literal: 382263 };
// Official i18n message "Data" (zh 数据, zh-Hant 資料): the first word of the Data Migration row.
export const DATA_MESSAGE = { id: 'HKH-W-', literal: 354894 };
const MIGRATION_SOURCE = 'previousSessionMigration';
export const MENU_ORDER = ['avatar', 'appearance', 'language', 'usage', 'models', 'suggestions', 'migrate', 'connection', 'update'];
const NATIVE_ROWS = ['avatar', 'models', 'suggestions', 'update'];
// Memo cache slots of the official row elements (SettingsSheet stores them before +2993).
const MEMO_SLOTS = { usage: 19, appearance: 60, language: 71 };
export const SHEET_CHILD_INDEX = 3;

function literalStrings(buf, L, base, off, n) {
  const out = [];
  let p = base + off;
  while (out.length < n) {
    const t = buf[p++];
    let cnt = t & 0x0f;
    if (t & 0x80) cnt = (cnt << 8) | buf[p++];
    const type = (t >> 4) & 7;
    for (let i = 0; i < cnt; i++) {
      if (type === 4) { out.push(stringText(buf, L, buf.readUInt32LE(p))); p += 4; }
      else if (type === 5) { out.push(stringText(buf, L, buf.readUInt16LE(p))); p += 2; }
      else if (type === 6) { out.push(stringText(buf, L, buf[p])); p += 1; }
      else return null;
    }
  }
  return out;
}

/** Keys of object shape `index` (null if they are not all strings). */
function shapeKeys(buf, L, index) {
  const keyOff = align4(L.lvOff + L.literalValueBufferSize);
  const keySize = buf.readUInt32LE(84);
  const shapeCount = buf.readUInt32LE(88);
  if (index >= shapeCount) return null;
  const tableOff = align4(keyOff + keySize);
  const at = tableOff + 8 * index;
  if (at + 8 > buf.length) return null;
  return literalStrings(buf, L, keyOff, buf.readUInt32LE(at), buf.readUInt32LE(at + 4));
}

/**
 * Emits `dst = <label>`; pieces are char runs, { id } existing strings or { lit } i18n messages
 * (i18n._(<{id} literal>), r31 = i18n._). Char runs are String.fromCharCode(...) of 2 codes
 * (r9 / r0) per call, or 3 (r9 / r0 / r19) where allowed: SettingsSheet's frame reserves
 * outgoing-call room for Call3 only, so a Call4 also writes r40. `call4` is 'all' when r40
 * holds nothing live (any chunk), 'first' when dst is r40 (only the first chunk, whose result
 * then lands in r40), or 'none'. this = r1 (undefined; fromCharCode ignores it), r32 =
 * fromCharCode. dst must not be r9, r0 or r19.
 */
function emitLabel(emit, dst, pieces, call4 = 'none') {
  const loadNum = (reg, code) => (code < 256 ? ins(139 /* LoadConstUInt8 */, reg, code) : ins(OPX.LoadConstInt, reg, i32le(code)));
  const loadStr = (reg, id) => (id < 65536 ? ins(OPX.LoadConstString, reg, u16le(id)) : ins(OPX.LoadConstStringLongIndex, reg, u32le(id)));
  const ARGS = [9, 0, 19];
  let first = true;
  const put = () => {
    if (first) { first = false; return dst; }
    return 9;
  };
  for (const piece of pieces) {
    if (typeof piece !== 'string' && piece.cap !== undefined) {
      // dst += cap + word.slice(1); r32 = slice, r0 = 1 (set up by the caller).
      const target = put();
      emit(loadStr(target, piece.cap));
      if (target !== dst) emit(ins(OPX.Add, dst, dst, 9));
      emit(loadStr(9, piece.w));
      emit(ins(OPX.Call2, 9, 32, 9, 0));
      emit(ins(OPX.Add, dst, dst, 9));
      continue;
    }
    if (typeof piece !== 'string') {
      const target = put();
      if (piece.lit !== undefined) {
        emit(ins(OPX.NewObjectWithBufferLong, target, u32le(347), u32le(piece.lit)));
        emit(ins(OPX.Call2, target, 31, 1, target));
      } else {
        emit(loadStr(target, piece.id));
      }
      if (target !== dst) emit(ins(OPX.Add, dst, dst, 9));
      continue;
    }
    for (let i = 0; i < piece.length;) {
      const wide = call4 === 'all' || (call4 === 'first' && first);
      const chunk = piece.slice(i, i + (wide ? 3 : 2));
      i += chunk.length;
      const target = put();
      [...chunk].forEach((ch, j) => emit(loadNum(ARGS[j], ch.charCodeAt(0))));
      emit(ins([OPX.Call2, OPX.Call3, OPX.Call4][chunk.length - 1], target, 32, 1, ...ARGS.slice(0, chunk.length)));
      if (target !== dst) emit(ins(OPX.Add, dst, dst, 9));
    }
  }
}

/** Expected / new bytes of a run of DefineOwnInDenseArray arr, reg, i. */
const denseWrites = (arr, list) => Buffer.concat(list.map(([reg, i]) => ins(90, arr, reg, i)));

/** Small assembler over one SettingsSheet range; jumps are fixed up with absolute (+rel) labels. */
function rangeAsm(start) {
  const code = [];
  const fix = [];                                                   // [at, operandOffset, label, width]
  const a = {
    pos: start,
    labels: {},
    emit(b) { code.push(b); a.pos += b.length; },
    here(name) { a.labels[name] = a.pos; },
    far(op, label, ...regs) { fix.push([a.pos, 1, label, 4]); a.emit(ins(op, i32le(0), ...regs)); },
    near(op, label, ...regs) { fix.push([a.pos, 1, label, 1]); a.emit(ins(op, 0, ...regs)); },
    build(labels) {
      const block = Buffer.concat(code);
      for (const [at, off, label, width] of fix) {
        const target = a.labels[label] ?? labels[label];
        if (target === undefined) throw new Error(`label ${label}`);
        const d = target - at;
        if (width === 4) block.writeInt32LE(d, at - start + off);
        else {
          if (d < -128 || d > 127) throw new Error(`short jump to ${label} out of range (${d})`);
          block.writeInt8(d, at - start + off);
        }
      }
      return block;
    },
  };
  return a;
}

/**
 * Rebuilds the rokbot section (see above). Input must be applyConnectionEntry() output.
 * Returns { buffer, applied, reason, edits, size }; the input is never mutated.
 */
export function applySettingsMenu(hbcBuffer) {
  const skip = reason => ({ buffer: hbcBuffer, applied: false, reason, edits: [] });
  const L = parseLayout(hbcBuffer);
  if (!L) return skip('not a Hermes v98 bytecode file');
  const buf = Buffer.from(hbcBuffer);
  const settings = findUniqueFunction(buf, L, 'SettingsSheet', Object.keys(SETTINGS_PROFILES).map(Number));
  if (!settings) return skip('SettingsSheet not found exactly once');
  const P = SETTINGS_PROFILES[settings.size];
  const is127 = settings.size === 4364;
  const S = rel => settings.offset + rel;
  const expectAt = (abs, bytes) => buf.subarray(abs, abs + bytes.length).equals(bytes);

  const words = is127
    ? ['Icon', 'Style', 'Settings', 'App', 'Grok Bot', 'viewModel', 'ZodInput', 'useUpdates', 'customData', MIGRATION_SOURCE, 'slice']
    : ['Icon', 'Style', 'Settings', 'App', 'M', 'I', 'U', 'model', 'input', 'updates', MIGRATION_SOURCE, 'slice'];
  const wanted = new Set([BRAND_NAME, 'jsxs', 'charCodeAt', 'String', 'fromCharCode', ' ', '&', 'Diagnostics', 'string', 'push',
    SUGGESTIONS_MESSAGE.id, 'exyUec', ...(is127 ? [] : [DATA_MESSAGE.id]), ...words]);
  const ids = findStringIds(buf, L, wanted);
  const sid = {};
  for (const name of wanted) {
    if (ids.get(name).length !== 1) return skip(`string "${name}" not found exactly once`);
    sid[name] = ids.get(name)[0];
  }
  if (sid.jsxs >= 256 || sid.charCodeAt >= 256 || sid.push >= 256 || sid.slice >= 256 || sid.String >= 65536 || sid.fromCharCode >= 65536) {
    return skip('string ids out of range');
  }
  for (const name of [' ', '&', 'Diagnostics', 'string']) if (sid[name] >= 65536) return skip(`string "${name}" needs a long index`);

  const idShape = findShapeByKeys(buf, L, ['id']);
  const rowShape = findShapeByKeys(buf, L, ['label', 'onPress']);
  const groupShape = findShapeByKeys(buf, L, ['header', 'children']);
  if (idShape === null || rowShape === null || groupShape === null) return skip('required object shapes not found');
  const exyLiteral = findIdLiteralOffset(buf, L, sid.exyUec);
  const suggestionsLiteral = findIdLiteralOffset(buf, L, sid[SUGGESTIONS_MESSAGE.id]);
  if (exyLiteral === null) return skip('{id:exyUec} literal not found');
  if (suggestionsLiteral === null) return skip(`{id:${SUGGESTIONS_MESSAGE.id}} literal not found`);
  if (!is127 && !expectAt(L.lvOff + DATA_MESSAGE.literal, Buffer.concat([Buffer.from([0x41]), u32le(sid[DATA_MESSAGE.id])]))) {
    return skip(`{id:${DATA_MESSAGE.id}} literal not found`);
  }
  const twoNullLit = is127 ? buf.readUInt32LE(S(P.fbNewObj - 4)) : 114747;
  if (buf[L.lvOff + twoNullLit] !== 0x02) return skip('two-null literal differs');

  const sheetRegs = [[30, 0], [29, 1], [15, 2], [28, 3], [27, 4], [14, 5], [12, 6],
    [26, 7], [25, 8], [24, 9], [11, 10], [23, 11], [10, 12], [9, 13], [8, 14], [22, 15], [21, 16]];
  const checks = [
    // account group children -> PutOwnBySlotIdx r9, r27, 0
    [P.accountArrAt, Buffer.concat([ins(8, 27, u16le(P.accountArrCount)), denseWrites(27, P.accountRegs), hex('52 09 1b 00')])],
    // Usage element (r9) stored in memo slot 19 ; Mov rUsage, r9
    [P.usageMemoAt, Buffer.from([0x8b, 0x00, P.usageMemoSlot, 0x61, 0x07, 0x00, 0x09])],
    [P.usageMovAt, Buffer.from([0x10, P.usageMovReg, 0x09])],
    // Appearance row element (r9) -> memo slot ; Mov r19, r9
    [P.appearanceMemoAt, Buffer.from([0x8b, 0x00, P.appearanceMemoSlot, 0x61, 0x07, 0x00, 0x09, 0x10, 0x13, 0x09])],
    // Language row element (r9) -> memo slot ; Mov r10, r9
    [P.languageMemoAt, Buffer.from([0x8b, 0x00, P.languageMemoSlot, 0x61, 0x07, 0x00, 0x09, 0x10, 0x0a, 0x09])],
    // [Notifications, Sound, Appearance, Language, Haptics, DataSharing] ; PutOwnBySlotIdx r9, r35, 0
    [P.prefsArrAt, Buffer.concat([ins(8, 35, u16le(6)), denseWrites(35, [[39, 0], [23, 1], [19, 2], [10, 3], [37, 4], [36, 5]]), hex('52 09 23 00')])],
    // rokbot.3 label builder at deadBlock: r39 = i18n._({id:'exyUec'})
    [P.deadBlock, Buffer.concat([ins(OPX.NewObjectWithBufferLong, 39, u32le(idShape), u32le(exyLiteral)), ins(OPX.Call2, 39, 31, 1, 39)])],
    // memo check of the group and pre-row instructions
    [P.feedbackMemo, hex(P.memoCheckHex)],
    [P.fbNull, hex(P.preRowHex)],
    // NewObjectWithBufferLong r35, rowShape, twoNullLit ({label, onPress}) ; JmpLong -> deadBlock ; padding
    [P.fbNewObj - 10, ins(OPX.NewObjectWithBufferLong, 35, u32le(rowShape), u32le(twoNullLit))],
    [P.fbNewObj, Buffer.concat([ins(OPX.JmpLong, i32le(P.deadBlock - P.fbNewObj)), hex('94 00 94 00 94 00 94 00 94 00')])],
    // PutOwnBySlotIdx r35, r39, 0 ; CreateClosureLongIndex r38, ...
    [P.fbBack, hex('52 23 27 00 85 26 26')],
    // Call3 r35, r37, r1, r36, r35 ; PutOwnBySlotIdx r32, r35, 0 ; Call3 r19, r34, r1, r33, r32
    [P.fbCall3At, hex('6f 23 25 01 24 23 52 20 23 00 6f 13 22 01 21 20')],
    // LoadConstUInt8 r0, feedbackMemoSlot (memo store of the group) ; Mov r9, r19
    [P.memoStoreAt, Buffer.from([0x8b, 0x00, P.feedbackMemoSlot])],
    [P.groupMovAt, hex('10 09 13')],
    // NewArray r20, 17 ; sheet children
    [P.sheetArrAt, Buffer.concat([ins(8, 20, u16le(17)), denseWrites(20, sheetRegs)])],
  ];
  for (const [rel, bytes] of checks) {
    if (!expectAt(S(rel), bytes)) return skip(`SettingsSheet bytes differ at +${rel}`);
  }
  // rokbot.3 label builder ends with a JmpLong to fbBack and is followed by free padding.
  let free = P.deadBlockEnd;
  while (free > P.deadBlock && buf[S(free - 1)] === OP.AsyncBreakCheck) free--;
  if (free > P.deadBlock + 160 || !expectAt(S(free - 5), ins(OPX.JmpLong, i32le(P.fbBack - (free - 5))))) {
    return skip('rokbot.3 label builder not found');
  }

  const resolve = pieces => pieces.map(p => {
    if (typeof p === 'string') return p;
    if (p.m) return { lit: suggestionsLiteral };
    if (p.cap) return { cap: sid[p.cap], w: sid[p.w] };
    return { id: sid[p.s] };
  });
  const POS = key => MENU_ORDER.indexOf(key);
  const shared = { back: P.fbBack, memo: P.memoStoreAt };
  const loadStr = (reg, id) => (id < 65536 ? ins(OPX.LoadConstString, reg, u16le(id)) : ins(OPX.LoadConstStringLongIndex, reg, u32le(id)));

  // --- Pr: prologue over the memo check, falls through to fbNull ----
  const Pr = rangeAsm(P.feedbackMemo);
  Pr.emit(ins(OPX.NewObjectWithBufferLong, 39, u32le(idShape), u32le(exyLiteral)));
  Pr.emit(ins(OPX.Call2, 39, 31, 1, 39));                          // r39 = i18n._({id:'exyUec'})
  Pr.emit(ins(OPX.GetByIdShort, 40, 39, P.rcCharCode, sid.charCodeAt));
  Pr.emit(ins(OPX.LoadConstZero, 9));
  Pr.emit(ins(OPX.Call2, 0, 40, 39, 9));                           // r0 = r39.charCodeAt(0)
  Pr.emit(ins(OPX.LoadConstInt, 9, i32le(0x8fde)));                // r9 = 连 (compared first in A)
  const prologue = Pr.build({});
  if (P.feedbackMemo + prologue.length > P.fbNull) return skip('menu prologue does not fit');

  // --- A + B: the dead block -----------------------------------------------------
  const A = rangeAsm(P.deadBlock);
  // A: labels (entered from fbNewObj with r35 = {label, onPress} object; r35 kept).
  A.emit(ins(OPX.GetGlobalObject, 19));
  A.emit(ins(OPX.TryGetById, 19, 19, P.rcString, u16le(sid.String)));     // r19 = String
  A.emit(ins(OPX.GetById, 32, 19, P.rcFromCharCode, u16le(sid.fromCharCode)));  // r32 = String.fromCharCode
  A.emit(ins(8 /* NewArray */, 34, u16le(MENU_ORDER.length)));     // r34 = spec
  A.near(OP.JStrictEqual, 'zh', 0, 9);                           // r9 = 连 (Pr)
  A.emit(ins(OPX.LoadConstInt, 9, i32le(0x9023)));                // 連
  A.far(214 /* JStrictNotEqualLong */, 'en', 0, 9);
  if (!is127) {
    A.here('zh');
    for (const key of ['avatar', 'models', 'suggestions']) {        // r40 is free: 3-code chunks
      emitLabel(A.emit, 39, [MENU_LABELS.zh[key]], 'all');
      A.emit(ins(90, 34, 39, POS(key)));
    }
    emitLabel(A.emit, 39, ['连接与诊断'], 'all');
    emitLabel(A.emit, 40, [MENU_LABELS.zh.update], 'first');       // stored by T
    emitLabel(A.emit, 19, ['迁移'], 'none');                       // r19 = suffix of the migrate label (M)
    A.far(OPX.JmpLong, 'migrate');
    A.here('en');
    A.emit(ins(OPX.LoadConstString, 9, u16le(sid[' '])));
    A.emit(ins(OPX.Add, 39, 39, 9));
    A.emit(ins(OPX.LoadConstString, 40, u16le(sid['&'])));
    A.emit(ins(OPX.Add, 39, 39, 40));
    A.emit(ins(OPX.Add, 39, 39, 9));
    A.emit(ins(OPX.LoadConstString, 40, u16le(sid.Diagnostics)));
    A.emit(ins(OPX.Add, 39, 39, 40));                             // "<Connection> & Diagnostics"
    for (const key of NATIVE_ROWS) {
      emitLabel(A.emit, 40, resolve(MENU_EN_PIECES[key]), 'first');
      if (key !== 'update') A.emit(ins(90, 34, 40, POS(key)));
      if (key === 'avatar') {                                     // the last String.fromCharCode call
        A.emit(ins(OPX.GetByIdShort, 32, 9, P.rcSlice, sid.slice)); // r32 = String.prototype.slice
        A.emit(ins(139, 0, 1));                                   // r0 = 1 (word.slice(1))
      }
    }
    // r19 = " Migration": ' ' + 'previousSessionMigration'.slice(15) (no "Migration" string in the bundle).
    A.emit(ins(OPX.LoadConstString, 19, u16le(sid[' '])));
    A.emit(ins(OPX.LoadConstString, 9, u16le(sid[MIGRATION_SOURCE])));
    A.emit(ins(139, 0, MIGRATION_SOURCE.indexOf('Migration')));
    A.emit(ins(OPX.Call2, 9, 32, 9, 0));
    A.emit(ins(OPX.Add, 19, 19, 9));
    // M (both branches): r9 = i18n._({id:'HKH-W-'}) + r19 ("数据迁移" / "資料迁移" / "Data Migration"),
    // stored into the spec by T.
    A.here('migrate');
    A.emit(ins(OPX.NewObjectWithBufferLong, 9, u32le(idShape), u32le(DATA_MESSAGE.literal)));
    A.emit(ins(OPX.Call2, 9, 31, 1, 9));
    A.emit(ins(OPX.Add, 9, 9, 19));
    A.far(OPX.JmpLong, 'tail');
  } else {
    // 1.27.0: HKH-W- is absent; build Chinese labels via fromCharCode and English labels via bundle slice().
    A.here('zh');
    for (const key of ['avatar', 'models', 'suggestions', 'update']) {
      emitLabel(A.emit, 39, [MENU_LABELS.zh[key]], 'all');
      A.emit(ins(90, 34, 39, POS(key)));
    }
    emitLabel(A.emit, 39, ['连接与诊断'], 'all');
    emitLabel(A.emit, 40, [MENU_LABELS.zh.migrate], 'first');      // stored into r34[POS('migrate')] by T
    A.far(OPX.JmpLong, 'tail');
    A.here('en');
    A.emit(loadStr(19, sid[' ']));                                 // r19 = ' '
    A.emit(ins(OPX.Add, 39, 39, 19));
    A.emit(loadStr(40, sid['&']));
    A.emit(ins(OPX.Add, 39, 39, 40));
    A.emit(ins(OPX.Add, 39, 39, 19));
    A.emit(loadStr(40, sid.Diagnostics));
    A.emit(ins(OPX.Add, 39, 39, 40));                             // "<Connection> & Diagnostics"
    A.emit(ins(OPX.GetByIdShort, 32, 19, P.rcSlice, sid.slice));  // r32 = String.prototype.slice
    const emitSlice = (dst, strName, start) => {
      A.emit(loadStr(dst, sid[strName]));
      A.emit(ins(139, 0, start));
      A.emit(ins(OPX.Call2, dst, 32, dst, 0));
    };
    // "Bot Icon Style" = 'Grok Bot'.slice(5) + ' ' + 'Icon' + ' ' + 'Style'
    emitSlice(40, 'Grok Bot', 5);
    A.emit(ins(OPX.Add, 40, 40, 19));
    A.emit(loadStr(9, sid.Icon));
    A.emit(ins(OPX.Add, 40, 40, 9));
    A.emit(ins(OPX.Add, 40, 40, 19));
    A.emit(loadStr(9, sid.Style));
    A.emit(ins(OPX.Add, 40, 40, 9));
    A.emit(ins(90, 34, 40, POS('avatar')));
    // "Model Settings" = 'viewModel'.slice(4) + ' ' + 'Settings'
    emitSlice(40, 'viewModel', 4);
    A.emit(ins(OPX.Add, 40, 40, 19));
    A.emit(loadStr(9, sid.Settings));
    A.emit(ins(OPX.Add, 40, 40, 9));
    A.emit(ins(90, 34, 40, POS('models')));
    // "Input Suggestions" = 'ZodInput'.slice(3) + ' ' + i18n._({id:'8J32PY'})
    emitSlice(40, 'ZodInput', 3);                                 // leaves r0 = 3
    A.emit(ins(OPX.Add, 40, 40, 19));
    A.emit(ins(OPX.NewObjectWithBufferLong, 9, u32le(idShape), u32le(suggestionsLiteral)));
    A.emit(ins(OPX.Call2, 9, 31, 1, 9));
    A.emit(ins(OPX.Add, 40, 40, 9));
    A.emit(ins(90, 34, 40, POS('suggestions')));
    // "App Updates" = 'App' + ' ' + 'useUpdates'.slice(3) (reuses r0 = 3)
    A.emit(loadStr(40, sid.App));
    A.emit(ins(OPX.Add, 40, 40, 19));
    A.emit(loadStr(9, sid.useUpdates));
    A.emit(ins(OPX.Call2, 9, 32, 9, 0));
    A.emit(ins(OPX.Add, 40, 40, 9));
    A.emit(ins(90, 34, 40, POS('update')));
    // "Data Migration" = 'customData'.slice(6) + ' ' + 'previousSessionMigration'.slice(15) -> r40 (stored by T)
    emitSlice(40, 'customData', 6);
    A.emit(ins(OPX.Add, 40, 40, 19));
    emitSlice(9, MIGRATION_SOURCE, MIGRATION_SOURCE.indexOf('Migration'));
    A.emit(ins(OPX.Add, 40, 40, 9));
    A.far(OPX.JmpLong, 'tail');
  }

  // B: rows (entered from menuToRows with r34 = spec incl. the connection row, r38 = no-op onPress,
  // r36 = InsetGroupNavRow, r37 = jsx, r33 = InsetGroup).
  const memoSlots = { usage: P.usageMemoSlot, appearance: P.appearanceMemoSlot, language: P.languageMemoSlot };
  A.here('rows');
  for (const key of ['appearance', 'language', 'usage']) {
    A.emit(ins(94 /* GetByIndex */, 9, 7, memoSlots[key]));        // the official element of this render
    A.emit(ins(90, 34, 9, POS(key)));
  }
  A.emit(ins(8, 40, u16le(0)));                                   // r40 = [] (children)
  A.emit(ins(OPX.LoadConstZero, 0));
  A.emit(ins(139, 19, 1));
  A.emit(ins(OPX.LoadConstString, 32, u16le(sid.string)));
  A.here('loop');
  A.emit(ins(93 /* GetByVal */, 39, 34, 0));                      // r39 = spec[r0]
  A.near(180 /* JmpUndefined */, 'done', 39);
  A.emit(ins(21 /* TypeOf */, 9, 39));
  A.near(213 /* JStrictNotEqual */, 'push', 9, 32);
  A.emit(ins(OPX.NewObjectWithBufferLong, 35, u32le(rowShape), u32le(twoNullLit)));
  A.emit(ins(82 /* PutOwnBySlotIdx */, 35, 39, 0));               // label
  A.emit(ins(82, 35, 38, 1));                                     // onPress: rokbot.3 no-op
  A.emit(ins(OPX.Call3, 39, 37, 1, 36, 35));                      // jsx(InsetGroupNavRow, props)
  A.here('push');
  A.emit(ins(OPX.GetByIdShort, 9, 40, P.rcPush, sid.push));
  A.emit(ins(OPX.Call2, 9, 9, 40, 39));                           // r40.push(r39)
  A.emit(ins(OPX.Add, 0, 0, 19));
  A.near(174 /* Jmp */, 'loop');
  A.here('done');
  A.emit(ins(OPX.NewObjectWithBufferLong, 32, u32le(groupShape), u32le(twoNullLit)));
  A.emit(loadStr(39, sid[BRAND_NAME]));
  A.emit(ins(82, 32, 39, 0));                                     // header: 'rokbot'
  A.emit(ins(82, 32, 40, 1));                                     // children
  A.emit(ins(59 /* LoadFromEnvironment */, 34, 6, P.jsxsEnvSlot));
  A.emit(ins(OPX.GetByIdShort, 34, 34, P.rcJsxs, sid.jsxs));
  A.emit(ins(OPX.Call3, 19, 34, 1, 33, 32));                      // r19 = jsxs(InsetGroup, props)
  A.far(OPX.JmpLong, 'memo');

  // T: shared tail of both label branches (menuTail, falls into fbBack).
  const T = rangeAsm(P.menuTail);
  if (!is127) {
    T.emit(ins(90, 34, 40, POS('update')));
    T.emit(ins(90, 34, 9, POS('migrate')));
  } else {
    T.emit(ins(90, 34, 40, POS('migrate')));
  }
  const tail = T.build({});
  // menuToRows: the connection row into the spec, then B.
  const C = rangeAsm(P.menuToRows);
  C.emit(ins(90, 34, 35, POS('connection')));
  C.far(OPX.JmpLong, 'rows');

  let block;
  try {
    block = A.build({ ...shared, tail: P.menuTail });
  } catch (error) {
    return skip(`menu program: ${error.message}`);
  }
  if (P.deadBlock + block.length > P.deadBlockEnd) return skip(`menu block does not fit (${block.length} bytes)`);
  const toRows = C.build({ rows: A.labels.rows });
  if (P.menuTail + tail.length > P.menuTailEnd || toRows.length > 10) return skip('menu tail does not fit');

  const edits = [];
  const write = (label, abs, bytes) => { bytes.copy(buf, abs); edits.push(label); };
  write('settings: account group without the Usage row', S(P.accountArrAt), Buffer.concat([
    ins(8, 27, u16le(P.accountArrCount - 1)), denseWrites(27, P.accountNewRegs),
  ]));
  write('settings: preferences group without Appearance and Language', S(P.prefsArrAt), Buffer.concat([
    ins(8, 35, u16le(4)), denseWrites(35, [[39, 0], [23, 1], [37, 2], [36, 3], [36, 3], [36, 3]]),
  ]));
  write('settings: rokbot section program in the dead link-group block', S(P.deadBlock), Buffer.concat([
    block, Buffer.alloc(P.deadBlockEnd - P.deadBlock - block.length, OP.AsyncBreakCheck),
  ]));
  write('settings: rokbot section rebuilt on every render (prologue over the memo check)', S(P.feedbackMemo), Buffer.concat([
    prologue, Buffer.alloc(P.fbNull - P.feedbackMemo - prologue.length, OP.AsyncBreakCheck),
  ]));
  write('settings: last label stored after the label builder', S(P.menuTail), Buffer.concat([
    tail, Buffer.alloc(P.menuTailEnd - P.menuTail - tail.length, OP.AsyncBreakCheck),
  ]));
  write('settings: feedback group -> rokbot section', S(P.menuToRows), Buffer.concat([
    toRows, Buffer.alloc(10 - toRows.length, OP.AsyncBreakCheck),
  ]));
  write('settings: rokbot section right after the account group', S(P.sheetArrAt + 12), denseWrites(20, [
    [15, 2], [9, SHEET_CHILD_INDEX], [28, 4], [27, 5], [14, 6], [12, 7], [26, 8], [25, 9], [24, 10], [11, 11], [23, 12], [10, 13],
  ]));
  const sha1 = crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest();
  sha1.copy(buf, buf.length - 20);
  return {
    buffer: buf, applied: true, reason: 'rokbot section right under the account card', edits,
    size: block.length, prologueSize: prologue.length, tailSize: tail.length,
  };
}

// ---------------------------------------------------------------------------
// rokbot.5b: the list arrangement switches in place, and its groups fold.
//
// rokbot.3/4 baked the mode into the paired bundle: the bell regenerated the bundle and reloaded
// React Native. Now the paired bundle always carries both arrangements and the mode lives in the
// official collapsed-sections state (AgentsService: query cache + device mirror), as the id
// 'sorted': the bell toggles it like a section fold, React re-renders the list in place and the
// choice survives cold starts. global.sorted mirrors it for recencyOf (the sort runs before the
// sections are resolved). Edits (size preserving, every original byte checked first):
//
//   recencyOf (whole body)       global.sorted ? lastMessageAt ?? lastActivityAt ?? 0 (never before
//                                createdAt) : the official 'activity' / 'row-updated' recency.
//   SidebarSectionsView.resolve  +18..+47  sections <- FeedbackSheet.call(params).
//   toggleSectionCollapsed +43   folds any id, not only the user's own sections (the generated
//                                groups and the 'sorted' mode flag); the choice is remembered by the
//                                official device mirror.
//   SearchButton (whole body)    returns FeedbackSheet(props, 1).
//   FeedbackSheet (whole body)   unreachable since applyConnectionEntry; three entry points:
//     (A) this = resolve params, no argument: the mode is collapsedSectionIds.includes('sorted');
//         off -> params.sections; on -> [{id, name, agentIds}] for the non-empty groups
//         Needs attention (pendingAction / awaitingUserResponse) -> In progress (isRunning /
//         isComposingMessage) -> Unread (hasUnread / unreadThreadCount) -> Read, rows kept in
//         the sorted order. The official section filter and fold logic do the rest.
//     (B) (props, 1) from SearchButton: the bell (label 'sort' / 'sorted', copper when on) and
//         the original Search button; hooks: useLingui, useCollapsedSectionIdsQuery (the bell
//         re-renders with the mode) and useSessionService(AgentsService.token), reached through
//         metro's __r with the module ids checked at build time.
//     (C) (pressEvent) the bell's onPress (closure over the AgentsService instance): flips
//         global.sorted and toggles 'sorted'. Nothing throws if the service is missing.
//   Titles are String.fromCharCode(...) of the Web wording; zh and en bodies are published, the
//   companion applies one (HermesPatcher). Registers follow each frame's number / non-pointer /
//   pointer split.
//
// Property caches: every GetById / TryGetById / PutById of a new body gets a real cache index, one
// per property name and kind (read / write), as the Hermes compiler allocates them, and the
// function header's ReadCacheSize / WriteCacheSize is raised (a verified header edit) when the
// body needs more entries than the official function had. Hermes v98 has no "caching disabled"
// index for these opcodes: the interpreter indexes CodeBlock's trailing cache arrays with the
// operand directly (the bound is only an assert), so the 255 used before read and wrote heap
// memory far past the cache and crashed the JS thread (SIGSEGV in libhermesvm) on cold starts.

export const LIST_MODE_ID = 'sorted';
export const LIST_GROUP_IDS = ['pending', 'running', 'unread', 'read'];
export const LIST_GROUP_TITLES = {
  zh: ['待处理', '进行中', '未读', '已读'],
  en: ['Needs attention', 'In progress', 'Unread', 'Read'],
};
const OPG = {
  NewObjectWithBufferLong: 2, NewObjectWithBuffer: 1, NewArray: 8, Mov: 16, Not: 19, StrictEq: 23, Add: 30,
  GetParentEnvironment: 52, StoreToEnvironment: 55, LoadFromEnvironment: 59, GetGlobalObject: 61,
  CreateFunctionEnvironment: 64, GetByIdShort: 68, GetById: 69, GetByIdLong: 70, TryGetById: 72, PutByIdLoose: 74,
  PutOwnBySlotIdx: 82, DefineOwnInDenseArray: 90, GetByVal: 93, Call1: 108, Call2: 110, Call3: 111, Call4: 112,
  Ret: 118, AsyncBreakCheck: 126, CreateClosure: 132, LoadParam: 137, LoadConstUInt8: 139, LoadConstInt: 140,
  LoadConstString: 144, LoadConstStringLongIndex: 145, LoadConstUndefined: 147, LoadConstNull: 148,
  LoadConstTrue: 149, LoadConstFalse: 150, LoadConstZero: 151,
  Jmp: 174, JmpTrue: 176, JmpFalse: 178, JmpUndefined: 180, JNotLess: 185, JGreater: 199, JNotEqual: 209,
  JStrictEqual: 211,
};
const JUMP_OPS = new Set([OPG.Jmp, OPG.JmpTrue, OPG.JmpFalse, OPG.JmpUndefined, OPG.JNotLess, OPG.JGreater, OPG.JNotEqual, OPG.JStrictEqual]);

/**
 * Tiny assembler. Jumps are relative to the jump instruction's first byte; `jump` emits the
 * Addr8 form, `far` the Addr32 form (opcode + 1).
 */
function assembler() {
  const parts = [];
  const labels = {};
  const fixups = [];
  const readCache = new Map();
  const writeCache = new Map();
  const cacheIndex = (map, id) => {
    if (!map.has(id)) map.set(id, map.size);
    if (map.size > 255) throw new Error('more than 255 property cache entries');
    return map.get(id);
  };
  let pos = 0;
  const a = {
    /** Read cache index for property name `id` (one per name, as the Hermes compiler assigns them). */
    rc(id) { return cacheIndex(readCache, id); },
    /** Write cache index for property name `id`. */
    wc(id) { return cacheIndex(writeCache, id); },
    get readCacheSize() { return readCache.size; },
    get writeCacheSize() { return writeCache.size; },
    emit(b) { parts.push(b); pos += b.length; return a; },
    jump(op, label, ...regs) {
      if (!JUMP_OPS.has(op)) throw new Error(`not a jump: ${op}`);
      fixups.push({ at: pos, label, long: false });
      return a.emit(Buffer.from([op, 0, ...regs]));
    },
    far(op, label, ...regs) {
      if (!JUMP_OPS.has(op)) throw new Error(`not a jump: ${op}`);
      fixups.push({ at: pos, label, long: true });
      return a.emit(Buffer.from([op + 1, 0, 0, 0, 0, ...regs]));
    },
    label(name) { if (name in labels) throw new Error(`label ${name} twice`); labels[name] = pos; return a; },
    get pos() { return pos; },
    build() {
      const body = Buffer.concat(parts);
      for (const f of fixups) {
        if (!(f.label in labels)) throw new Error(`label ${f.label} missing`);
        const d = labels[f.label] - f.at;
        if (f.long) body.writeInt32LE(d, f.at + 1);
        else {
          if (d < -128 || d > 127) throw new Error(`jump to ${f.label} out of range`);
          body.writeInt8(d, f.at + 1);
        }
      }
      body.readCacheSize = readCache.size;
      body.writeCacheSize = writeCache.size;
      return body;
    },
  };
  return a;
}

function loadString(a, reg, id) {
  return id < 65536 ? a.emit(ins(OPG.LoadConstString, reg, u16le(id))) : a.emit(ins(OPG.LoadConstStringLongIndex, reg, u32le(id)));
}

function getById(a, dst, obj, id) {
  if (id < 256) return a.emit(ins(OPG.GetByIdShort, dst, obj, a.rc(id), id));
  if (id < 65536) return a.emit(ins(OPG.GetById, dst, obj, a.rc(id), u16le(id)));
  return a.emit(ins(OPG.GetByIdLong, dst, obj, a.rc(id), u32le(id)));
}

function tryGetById(a, dst, obj, id) {
  if (id >= 65536) throw new Error('TryGetById needs a 16-bit string id');
  return a.emit(ins(OPG.TryGetById, dst, obj, a.rc(id), u16le(id)));
}

function putByIdLoose(a, obj, value, id) {
  if (id >= 65536) throw new Error('PutByIdLoose needs a 16-bit string id');
  return a.emit(ins(OPG.PutByIdLoose, obj, value, a.wc(id), u16le(id)));
}

// Strings the new bodies use. Property names (GetById / PutById / TryGetById) must be identifiers;
// 'pending' + 'Action' is read with GetByVal: "pendingAction" is not a string of this bundle.
const LIVE_PROPS = ['awaitingUserResponse', 'isRunning', 'isComposingMessage', 'hasUnread', 'unreadThreadCount',
  'lastActivityAt', 'updatedAt', 'createdAt', 'localActivityAt', 'isTeammateSharedBot', 'Math', 'max', 'id', 'push', 'length',
  'String', 'fromCharCode', 'Array', 'isArray', 'includes', 'agents', 'sections', 'collapsedSectionIds', '__r',
  'useCollapsedSectionIdsQuery', 'data', 'useSessionService', 'AgentsService', 'token', 'currentCollapsedSections',
  'toggleSectionCollapsed', 'isSelected', 'onPress', 'useLingui', '_', 'jsx', 'CursorIcon', 'SandButton', LIST_MODE_ID,
  LIST_SORT_FIELD];
const LIVE_TEXTS = ['pending', 'Action', 'running', 'unread', 'read', 'activity', 'row-updated', 'bell', 'sort', 'primary',
  '#C27400'];

function liveStrings(buf, L) {
  const names = new Set([...LIVE_PROPS, ...LIVE_TEXTS]);
  const ids = findStringIds(buf, L, names);
  const g = {};
  for (const name of names) {
    if (ids.get(name).length !== 1) return null;
    g[name] = ids.get(name)[0];
  }
  for (const name of LIVE_PROPS) if (stringIsPlain(buf, L, g[name])) return null;
  return g;
}

// Metro module ids (fn0 __d(factory, id, deps)) of the modules the bell reaches with __r, and
// the export each one must define.
const LIVE_MODULES = [
  { key: 'queries', factorySize: 2591, export: 'useCollapsedSectionIdsQuery' },
  { key: 'session', factorySize: null, export: 'useSessionService' },
  { key: 'agents', factorySize: 3471, export: 'AgentsService' },
];

/** factory function index -> metro module id, from the global function's __d(...) calls. */
function metroModuleIds(buf, L, g) {
  const fn0 = functionInfo(buf, L, 0);
  const sidD = findStringIds(buf, L, new Set(['__d'])).get('__d');
  if (sidD.length !== 1) return null;
  const out = new Map();
  const end = fn0.offset + fn0.size;
  // TryGetById rA, rG, c, '__d' ; LoadConstUInt8|LoadConstInt|LoadConstZero rId ; NewArray* ; CreateClosure rF, rE, fn
  const tryD = Buffer.concat([Buffer.from([OPG.TryGetById]), Buffer.alloc(3), u16le(sidD[0])]);
  for (let p = fn0.offset; p < end - 8; p++) {
    if (buf[p] !== OPG.TryGetById || buf.readUInt16LE(p + 4) !== sidD[0]) continue;
    let q = p + tryD.length, id;
    if (buf[q] === OPG.LoadConstUInt8) { id = buf[q + 2]; q += 3; }
    else if (buf[q] === OPG.LoadConstInt) { id = buf.readInt32LE(q + 2); q += 6; }
    else if (buf[q] === OPG.LoadConstZero) { id = 0; q += 2; }
    else continue;
    // NewArrayWithBuffer (8 bytes) / NewArrayWithBufferLong (10) / NewArray (4)
    if (buf[q] === 6) q += 8; else if (buf[q] === 7) q += 10; else if (buf[q] === OPG.NewArray) q += 4; else continue;
    if (buf[q] === OPG.CreateClosure) out.set(buf.readUInt16LE(q + 3), id);
    else if (buf[q] === 133) out.set(buf.readUInt32LE(q + 3), id);
  }
  return out;
}

/** The metro module id whose factory exports `name` (PutById exports.name or defineProperty(exports, 'name')). */
function moduleExporting(buf, L, modules, name, nameId) {
  const hits = [];
  for (const [index, id] of modules) {
    const f = functionInfo(buf, L, index);
    const body = buf.subarray(f.offset, f.offset + f.size);
    for (let p = 0; p + 6 <= body.length; p++) {
      const op = body[p];
      if ((op === 75 || op === 74) && body.readUInt16LE(p + 4) === nameId) { hits.push(id); break; }   // PutByIdStrict/Loose exports.name
      if (op === OPG.LoadConstString && body.readUInt16LE(p + 2) === nameId && body[p + 4] === OPG.Call4) { hits.push(id); break; }
    }
  }
  return hits.length === 1 ? hits[0] : null;
}

/** recencyOf: global.sorted ? last message : the official recency. r0 number, r1 non-pointer. */
function recencyLiveBody(g) {
  const a = assembler();
  a.emit(ins(OPG.LoadParam, 2, 1));                        // row
  a.emit(ins(OPG.LoadParam, 4, 2));                        // mode
  a.emit(ins(OPG.GetGlobalObject, 3));
  tryGetById(a, 7, 3, g.Math);
  getById(a, 6, 7, g.max);
  a.emit(ins(OPG.LoadConstNull, 1));
  getById(a, 5, 3, g[LIST_MODE_ID]);                      // global.sorted (undefined when never set)
  a.jump(OPG.JmpTrue, 'ours', 5);
  loadString(a, 5, g.activity);
  a.jump(OPG.JStrictEqual, 'act', 5, 4);
  loadString(a, 5, g['row-updated']);
  a.jump(OPG.JStrictEqual, 'row', 5, 4);
  a.emit(ins(OPG.LoadConstUndefined, 5));
  a.emit(ins(OPG.Ret, 5));
  a.label('row');                                          // official 'row-updated'
  a.emit(ins(OPG.GetParentEnvironment, 5, 0));
  a.emit(ins(OPG.LoadFromEnvironment, 8, 5, 1));
  getById(a, 5, 8, g.isTeammateSharedBot);
  a.emit(ins(OPG.Call2, 5, 5, 8, 2));
  a.jump(OPG.JmpTrue, 'shared', 5);
  getById(a, 4, 2, g.lastActivityAt);
  a.jump(OPG.JNotEqual, 'upd', 4, 1);
  a.emit(ins(OPG.LoadConstZero, 4));
  a.label('upd');
  getById(a, 3, 2, g.updatedAt);
  a.jump(OPG.Jmp, 'max2');                                 // max(lastActivityAt ?? 0, updatedAt)
  a.label('ours');
  getById(a, 4, 2, g[LIST_SORT_FIELD]);
  a.jump(OPG.JNotEqual, 'created', 4, 1);                  // lastMessageAt ?? ...
  a.label('shared');
  getById(a, 4, 2, g.lastActivityAt);
  a.jump(OPG.JNotEqual, 'created', 4, 1);
  a.emit(ins(OPG.LoadConstZero, 4));
  a.label('created');
  getById(a, 3, 2, g.createdAt);
  a.label('max2');
  a.emit(ins(OPG.Call3, 3, 6, 7, 4, 3));
  a.emit(ins(OPG.Ret, 3));
  a.label('act');                                          // official 'activity'
  getById(a, 4, 2, g.localActivityAt);
  a.jump(OPG.JNotEqual, 'la', 4, 1);
  a.emit(ins(OPG.LoadConstZero, 4));
  a.label('la');
  getById(a, 5, 2, g.lastActivityAt);
  a.jump(OPG.JNotEqual, 'ca', 5, 1);
  a.emit(ins(OPG.LoadConstZero, 5));
  a.label('ca');
  getById(a, 3, 2, g.createdAt);
  a.emit(ins(OPG.Call4, 3, 6, 7, 4, 5, 3));
  a.emit(ins(OPG.Ret, 3));
  return a.build();
}

/** r2 (non-pointer) = Array.isArray(list) && list.includes('sorted'); scratch r10..r13 (pointers). */
function emitModeOf(a, g, list, tag) {
  a.emit(ins(OPG.LoadConstFalse, 2));
  a.emit(ins(OPG.GetGlobalObject, 10));
  tryGetById(a, 11, 10, g.Array);
  getById(a, 12, 11, g.isArray);
  a.emit(ins(OPG.Call2, 12, 12, 11, list));
  a.far(OPG.JmpFalse, `${tag}:off`, 12);
  getById(a, 12, list, g.includes);
  loadString(a, 13, g[LIST_MODE_ID]);
  a.emit(ins(OPG.Call2, 12, 12, list, 13));
  a.far(OPG.JmpFalse, `${tag}:off`, 12);
  a.emit(ins(OPG.LoadConstTrue, 2));
  a.label(`${tag}:off`);
}

function emitTitle(a, dst, title, { str, fcc, tmp, codesBase }) {
  const codes = [...title].map(ch => ch.codePointAt(0));
  if (codes.some(c => c > 0xffff)) throw new Error('title outside the BMP');
  for (let k = 0; k < codes.length; k += 3) {
    const chunk = codes.slice(k, k + 3);
    chunk.forEach((c, j) => a.emit(ins(OPG.LoadConstInt, codesBase + j, i32le(c))));
    const out = k === 0 ? dst : tmp;
    a.emit(ins([OPG.Call2, OPG.Call3, OPG.Call4][chunk.length - 1], out, fcc, str, ...chunk.map((_, j) => codesBase + j)));
    if (k > 0) a.emit(ins(OPG.Add, dst, dst, tmp));
  }
}

/**
 * FeedbackSheet's new body (see above): (props, 1) -> B, no receiver -> C, else A. Frame: r0-r1 number, r2-r5 non-pointer, r6.. pointer.
 * `ctx`: { g, selfIndex, modules: {queries, session, agents}, titles, literals }.
 */
function emitNewObjectWithBuffer(emit, reg, shape, lit) {
  if (shape < 65536 && lit < 65536) {
    emit(ins(OPG.NewObjectWithBuffer, reg, u16le(shape), u16le(lit)));
  } else {
    emit(ins(OPG.NewObjectWithBufferLong, reg, u32le(shape), u32le(lit)));
  }
}

function feedbackSheetLiveBody({ g, selfIndex, modules, titles, literals }) {
  const a = assembler();
  const PROP = (dst, obj, name) => getById(a, dst, obj, g[name]);
  // (props, 1) -> B; this == null -> C (an event handler is called without a receiver); else A.
  a.emit(ins(OPG.LoadParam, 6, 1));
  a.emit(ins(OPG.LoadParam, 7, 2));
  a.far(OPG.JmpUndefined, 'notB', 7);
  a.far(OPG.Jmp, 'B');
  a.label('notB');
  a.emit(ins(OPG.LoadParam, 8, 0));
  a.emit(ins(OPG.LoadConstNull, 3));
  a.far(OPG.JNotEqual, 'A', 8, 3);
  a.far(OPG.Jmp, 'C');

  a.label('B');

  // (B) the bell + Search, rendered for SearchButton (props in r6).
  a.emit(ins(OPG.GetParentEnvironment, 8, 0));             // SearchButton's module scope
  a.emit(ins(OPG.LoadConstUndefined, 4));
  a.emit(ins(OPG.LoadFromEnvironment, 9, 8, 1));
  PROP(9, 9, 'useLingui');
  a.emit(ins(OPG.Call1, 9, 9, 4));                         // useLingui() (as SearchButton did)
  PROP(14, 9, '_');                                        // i18n._
  a.emit(ins(OPG.LoadFromEnvironment, 15, 8, 4));
  PROP(15, 15, 'jsx');
  a.emit(ins(OPG.LoadFromEnvironment, 16, 8, 3));
  PROP(16, 16, 'CursorIcon');
  a.emit(ins(OPG.LoadFromEnvironment, 17, 8, 2));
  PROP(17, 17, 'SandButton');
  a.emit(ins(OPG.GetGlobalObject, 18));
  tryGetById(a, 19, 18, g.__r);
  a.emit(ins(OPG.LoadConstInt, 20, i32le(modules.queries)));
  a.emit(ins(OPG.Call2, 20, 19, 4, 20));
  PROP(20, 20, 'useCollapsedSectionIdsQuery');
  a.emit(ins(OPG.Call1, 20, 20, 4));                       // hook: re-renders the bell with the mode
  PROP(21, 20, 'data');
  emitModeOf(a, g, 21, 'B');                               // r2 = mode
  putByIdLoose(a, 18, 2, g[LIST_MODE_ID]);
  a.emit(ins(OPG.LoadConstInt, 22, i32le(modules.session)));
  a.emit(ins(OPG.Call2, 22, 19, 4, 22));
  PROP(22, 22, 'useSessionService');
  a.emit(ins(OPG.LoadConstInt, 23, i32le(modules.agents)));
  a.emit(ins(OPG.Call2, 23, 19, 4, 23));
  PROP(23, 23, 'AgentsService');
  PROP(23, 23, 'token');
  a.emit(ins(OPG.Call2, 22, 22, 4, 23));                   // hook: the AgentsService instance
  a.emit(ins(OPG.CreateFunctionEnvironment, 24, 1));
  a.emit(ins(OPG.StoreToEnvironment, 24, 0, 22));
  a.emit(ins(OPG.CreateClosure, 25, 24, u16le(selfIndex)));    // onPress -> (C)
  // bell icon {name:'bell', variant, size:20, tone, color, weight:'medium'}
  a.emit(ins(OPG.NewObjectWithBufferLong, 26, u32le(literals.iconColorShape), u32le(literals.iconColorLit)));
  loadString(a, 27, g.bell);
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 27, 0));
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 4, 1));               // variant: undefined (the literal has null)
  a.emit(ins(OPG.LoadConstUInt8, 27, 20));
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 27, 2));
  a.jump(OPG.JmpTrue, 'Bon', 2);
  loadString(a, 27, g.primary);
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 27, 3));              // tone 'primary'
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 4, 4));               // color undefined
  loadString(a, 28, g.sort);
  a.jump(OPG.Jmp, 'Bicon');
  a.label('Bon');
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 4, 3));               // no tone (a tone wins over color)
  loadString(a, 27, g['#C27400']);
  a.emit(ins(OPG.PutOwnBySlotIdx, 26, 27, 4));              // copper
  loadString(a, 28, g[LIST_MODE_ID]);                      // label 'sorted'
  a.label('Bicon');
  a.emit(ins(OPG.Call3, 26, 15, 4, 16, 26));               // <CursorIcon/>
  emitNewObjectWithBuffer(b => a.emit(b), 27, literals.toolbarButtonShape, literals.toolbarButtonLit);
  a.emit(ins(OPG.PutOwnBySlotIdx, 27, 28, 1));              // accessibilityLabel
  a.emit(ins(OPG.PutOwnBySlotIdx, 27, 25, 2));              // onPress
  a.emit(ins(OPG.PutOwnBySlotIdx, 27, 26, 3));              // icon
  a.emit(ins(OPG.Call3, 29, 15, 4, 17, 27));               // r29 = bell <SandButton/>
  PROP(30, 6, 'isSelected');
  a.jump(OPG.JmpFalse, 'Bonly', 30);
  PROP(31, 6, 'onPress');
  a.emit(ins(OPG.NewObjectWithBufferLong, 32, u32le(literals.idShape), u32le(literals.searchLabelLit)));
  a.emit(ins(OPG.Call2, 32, 14, 4, 32));                   // i18n._({id:'A1taO8'}) "Search"
  emitNewObjectWithBuffer(b => a.emit(b), 33, literals.toolbarButtonShape, literals.toolbarButtonLit);
  a.emit(ins(OPG.PutOwnBySlotIdx, 33, 32, 1));
  a.emit(ins(OPG.PutOwnBySlotIdx, 33, 31, 2));
  a.emit(ins(OPG.NewObjectWithBufferLong, 34, u32le(literals.searchIconShape), u32le(literals.searchIconLit)));
  a.emit(ins(OPG.Call3, 34, 15, 4, 16, 34));
  a.emit(ins(OPG.PutOwnBySlotIdx, 33, 34, 3));
  a.emit(ins(OPG.Call3, 34, 15, 4, 17, 33));               // the original Search button
  a.emit(ins(OPG.NewArray, 35, u16le(2)));
  a.emit(ins(OPG.DefineOwnInDenseArray, 35, 29, 0));
  a.emit(ins(OPG.DefineOwnInDenseArray, 35, 34, 1));
  a.emit(ins(OPG.Ret, 35));
  a.label('Bonly');
  a.emit(ins(OPG.Ret, 29));

  // (C) bell onPress: flip the mode (closure env slot 0 = AgentsService instance).
  a.label('C');
  a.emit(ins(OPG.LoadConstUndefined, 4));
  a.emit(ins(OPG.GetParentEnvironment, 8, 0));
  a.emit(ins(OPG.LoadFromEnvironment, 9, 8, 0));
  a.emit(ins(OPG.LoadConstNull, 3));
  a.far(OPG.JNotEqual, 'Csvc', 9, 3);
  a.emit(ins(OPG.Ret, 4));
  a.label('Csvc');
  PROP(14, 9, 'toggleSectionCollapsed');
  a.far(OPG.JmpUndefined, 'Cdone', 14);
  PROP(15, 9, 'currentCollapsedSections');
  a.far(OPG.JmpUndefined, 'Cdone', 15);
  a.emit(ins(OPG.Call1, 15, 15, 9));
  emitModeOf(a, g, 15, 'C');
  a.emit(ins(OPG.Not, 3, 2));
  a.emit(ins(OPG.GetGlobalObject, 16));
  putByIdLoose(a, 16, 3, g[LIST_MODE_ID]);   // before the re-render sorts
  loadString(a, 17, g[LIST_MODE_ID]);
  a.emit(ins(OPG.Call2, 14, 14, 9, 17));                   // toggleSectionCollapsed('sorted')
  a.label('Cdone');
  a.emit(ins(OPG.Ret, 4));

  // (A) sections for SidebarSectionsView.resolve (this = its params).
  a.label('A');
  PROP(9, 8, 'collapsedSectionIds');                       // r8 = this
  emitModeOf(a, g, 9, 'A');
  putByIdLoose(a, 10, 2, g[LIST_MODE_ID]);   // r10 = global (emitModeOf)
  a.far(OPG.JmpTrue, 'Agroups', 2);
  PROP(6, 8, 'sections');
  a.emit(ins(OPG.Ret, 6));                                 // official: the user's sections
  a.label('Agroups');
  PROP(9, 8, 'agents');
  const arrays = [14, 15, 16, 17];                         // pending, running, unread, read
  for (const r of arrays) a.emit(ins(OPG.NewArray, r, u16le(0)));
  PROP(18, 9, 'length');
  a.emit(ins(OPG.LoadConstZero, 19));                      // i (a number in a pointer register)
  a.emit(ins(OPG.LoadConstUInt8, 26, 1));
  a.label('Aloop');
  a.far(OPG.JNotLess, 'Adone', 19, 18);
  a.emit(ins(OPG.GetByVal, 20, 9, 19));                    // row
  a.emit(ins(OPG.LoadConstNull, 3));
  loadString(a, 22, g.pending);
  loadString(a, 23, g.Action);
  a.emit(ins(OPG.Add, 23, 22, 23));
  a.emit(ins(OPG.GetByVal, 23, 20, 23));
  a.far(OPG.JNotEqual, 'AP', 23, 3);                       // row.pendingAction != null
  PROP(23, 20, 'awaitingUserResponse');
  a.far(OPG.JNotEqual, 'AP', 23, 3);
  a.emit(ins(OPG.LoadConstTrue, 5));
  PROP(23, 20, 'isRunning');
  a.far(OPG.JStrictEqual, 'AR', 23, 5);
  PROP(23, 20, 'isComposingMessage');
  a.far(OPG.JStrictEqual, 'AR', 23, 5);
  PROP(23, 20, 'hasUnread');
  a.far(OPG.JmpTrue, 'AU', 23);
  PROP(23, 20, 'unreadThreadCount');
  a.emit(ins(OPG.LoadConstZero, 3));
  a.far(OPG.JGreater, 'AU', 23, 3);
  a.emit(ins(OPG.Mov, 21, 17));
  a.far(OPG.Jmp, 'Apush');
  a.label('AP');
  a.emit(ins(OPG.Mov, 21, 14));
  a.far(OPG.Jmp, 'Apush');
  a.label('AR');
  a.emit(ins(OPG.Mov, 21, 15));
  a.far(OPG.Jmp, 'Apush');
  a.label('AU');
  a.emit(ins(OPG.Mov, 21, 16));
  a.label('Apush');
  PROP(24, 21, 'push');
  PROP(25, 20, 'id');
  a.emit(ins(OPG.Call2, 24, 24, 21, 25));
  a.emit(ins(OPG.Add, 19, 19, 26));
  a.far(OPG.Jmp, 'Aloop');
  a.label('Adone');
  tryGetById(a, 10, 10, g.String);
  PROP(11, 10, 'fromCharCode');
  a.emit(ins(OPG.NewArray, 7, u16le(0)));
  LIST_GROUP_IDS.forEach((id, i) => {
    PROP(24, arrays[i], 'length');
    a.emit(ins(OPG.LoadConstZero, 3));
    a.far(OPG.JStrictEqual, `Askip${i}`, 24, 3);            // empty groups are left out
    a.emit(ins(OPG.NewObjectWithBufferLong, 8, u32le(literals.sectionShape), u32le(literals.sectionValues)));
    loadString(a, 9, g[id]);
    a.emit(ins(OPG.PutOwnBySlotIdx, 8, 9, 0));              // id
    emitTitle(a, 9, titles[i], { str: 10, fcc: 11, tmp: 28, codesBase: 29 });
    a.emit(ins(OPG.PutOwnBySlotIdx, 8, 9, 1));              // name
    a.emit(ins(OPG.PutOwnBySlotIdx, 8, arrays[i], 2));      // agentIds
    PROP(24, 7, 'push');
    a.emit(ins(OPG.Call2, 24, 24, 7, 8));
    a.label(`Askip${i}`);
  });
  a.emit(ins(OPG.Ret, 7));
  return a.build();
}

/** SearchButton: return FeedbackSheet(props, 1) in SearchButton's scope. r0 number, r1 non-pointer. */
function searchButtonLiveBody(selfIndex) {
  return Buffer.concat([
    ins(OPG.GetParentEnvironment, 3, 0),
    ins(OPG.CreateClosure, 2, 3, u16le(selfIndex)),
    ins(OPG.LoadConstUndefined, 1),
    ins(OPG.LoadParam, 4, 1),
    ins(OPG.LoadConstUInt8, 5, 1),
    ins(OPG.Call3, 2, 2, 1, 4, 5),
    ins(OPG.Ret, 2),
  ]);
}

function buildResolvePrologueOriginal(sectionsId, collapsedSectionIdsId) {
  return Buffer.concat([
    hex('45 04 03 02'), u16le(sectionsId),
    hex('45 08 03 03'), u16le(collapsedSectionIdsId),
    hex('93 01 39 02 00 01 39 02 01 01 39 02 02 01 39 02 03 01'),
  ]);
}
// toggleSectionCollapsed: JmpTrue @+7, r2 (the id is one of sections.current()).
const TOGGLE_CHECK_ORIGINAL = hex('b0 07 02');

/**
 * The live list arrangement for the paired bundle: { edits, titles: { zh, en } } (all applied
 * together, one titles set), or null when any anchor differs. Input is the paired template after
 * applyConnectionEntry (FeedbackSheet unreachable, donor 'lastMessageAt') and applyHomeBarBell.
 */
export function listSortEdits(hbcBuffer) {
  const L = parseLayout(hbcBuffer);
  if (!L) return null;
  const buf = hbcBuffer;
  // After applyConnectionEntry the donor entry reads "lastMessageAt" (exactly once).
  const anchors = connectionAnchors(buf, L, LIST_SORT_FIELD);
  if (anchors.error) return null;
  const { sid, recency, settings, profile: settingsProfile } = anchors;
  const R = rel => recency.offset + rel;
  const donor = sid.donor;
  if (stringIsPlain(buf, L, donor)) return null;
  const hashOff = identifierHashOffset(buf, L, donor);
  if (hashOff === null || buf.readUInt32LE(hashOff) !== hermesIdentifierHash(LIST_SORT_FIELD)) return null;
  // recencyOf as shipped: +6 'activity', +10 the activity branch, +131 localActivityAt, +147 lastActivityAt.
  const at = (abs, bytes) => buf.subarray(abs, abs + bytes.length).equals(bytes);
  if (!at(R(6), ins(OPX.LoadConstString, 3, u16le(sid.activity)))) return null;
  if (!at(R(10), Buffer.from([OP.JStrictEqual, 108, 3, 4]))) return null;
  const localActIns = sid.localActivityAt < 65536
    ? ins(OPX.GetById, 4, 2, 6, u16le(sid.localActivityAt))
    : ins(OPX.GetByIdLong, 4, 2, 6, u32le(sid.localActivityAt));
  if (!at(R(131), localActIns)) return null;
  if (!at(R(147), ins(OPX.GetById, 3, 2, 4, u16le(sid.lastActivityAt)))) return null;
  const g = liveStrings(buf, L);
  if (!g) return null;

  const names = new Set(['SidebarSectionsView', 'normalize', 'resolve', 'FeedbackSheet', 'toggleSectionCollapsed']);
  const fsid = findStringIds(buf, L, names);
  for (const name of names) if (fsid.get(name).length !== 1) return null;
  const one = name => fsid.get(name)[0];
  const byName = (name, sizes) => {
    const allowed = new Set(sizes);
    return findFunctions(buf, L, new Map([[one(name), name]])).get(name)?.filter(f => allowed.has(f.size)) || [];
  };
  const normalizeFns = byName('normalize', [451]);
  const resolveFns = byName('resolve', [199]);
  const feedback = byName('FeedbackSheet', [2698, 2706]);
  const toggleFns = byName('toggleSectionCollapsed', [126, 130]);
  if (normalizeFns.length !== 1 || resolveFns.length !== 1 || feedback.length !== 1 || toggleFns.length !== 1) return null;
  const normalize = normalizeFns[0], resolve = resolveFns[0], fs = feedback[0], toggle = toggleFns[0];
  if (fs.index >= 65536) return null;
  // FeedbackSheet's frame: 49 registers, r0-r1 number, r2-r5 non-pointer (the body relies on it).
  const fsHeader = functionHeader(buf, L, fs.index);
  if (!fsHeader || fsHeader.frame < 40 || fsHeader.numRegs !== 2 || fsHeader.nonPtrRegs !== 4) return null;
  const searchHeader = homeBellAnchors(buf, L);
  if (searchHeader.error) return null;
  const { search, bellLayout } = searchHeader;
  const sHeader = functionHeader(buf, L, search.index);
  if (!sHeader || sHeader.frame < 6 || sHeader.numRegs !== 1 || sHeader.nonPtrRegs !== 1) return null;
  const rHeader = functionHeader(buf, L, recency.index);
  if (!rHeader || rHeader.frame < 9 || rHeader.numRegs !== 1 || rHeader.nonPtrRegs !== 1) return null;

  // normalize +268 builds {id, name, agentIds}.
  const sectionShape = findShapeByKeys(buf, L, ['id', 'name', 'agentIds']);
  if (sectionShape === null || buf[normalize.offset + 268] !== OP.NewObjectWithBufferLong || buf[normalize.offset + 269] !== 14) return null;
  if (buf.readUInt32LE(normalize.offset + 270) !== sectionShape) return null;
  const sectionValues = buf.readUInt32LE(normalize.offset + 274);
  const resolvePrologueOriginal = buildResolvePrologueOriginal(g.sections, g.collapsedSectionIds);
  // resolve: +3 LoadParam r3,1; +18..+47; +48 GetByIdShort r3, r4, 4, 'length'.
  if (!at(resolve.offset + 3, hex('89 03 01')) || !at(resolve.offset + 18, resolvePrologueOriginal) || !at(resolve.offset + 48, hex('44 03 04 04'))) return null;
  // toggleSectionCollapsed: +13 GetById r3, r4, 0, 'sections'; +43/+45 JmpTrue; +50/+52 currentCollapsedSections.
  const toggleCheckRel = toggle.size === 130 ? 45 : 43;
  const toggleCurrSidRel = toggle.size === 130 ? 56 : 54;
  if (!at(toggle.offset + toggleCheckRel, TOGGLE_CHECK_ORIGINAL) || buf.readUInt16LE(toggle.offset + 17) !== g.sections
    || buf.readUInt16LE(toggle.offset + toggleCurrSidRel) !== g.currentCollapsedSections) return null;
  // The bell (applyHomeBarBell) is in place.
  const noopIndex = buf.readUInt32LE(settings.offset + settingsProfile.onPressIdxAt);
  const bell = searchButtonBody(searchHeader.sid, noopIndex, bellLayout);
  if (!at(search.offset, bell.body)) return null;
  // The literals (B) reuses, as the bell uses them.
  const medium = findStringIds(buf, L, new Set(['medium'])).get('medium');
  if (medium.length !== 1 || medium[0] >= 65536 || !at(L.lvOff + bellLayout.iconColorLit, Buffer.concat([hex('05 51'), u16le(medium[0])]))) return null;

  // Metro modules reached through __r.
  const factories = metroModuleIds(buf, L, g);
  if (!factories || factories.size < 1000) return null;
  const modules = {};
  for (const m of LIVE_MODULES) {
    const id = moduleExporting(buf, L, factories, m.export, g[m.export]);
    if (id === null) return null;
    modules[m.key] = id;
  }

  // A whole new body plus, when it needs more property cache entries than the official function
  // had, the header edit that sizes the caches for it (see "Property caches" above).
  const whole = (label, fn, body) => {
    if (body.length > fn.size) throw new Error(`${label}: ${body.length} > ${fn.size}`);
    const header = cacheSizeEdit(buf, L, fn.index, body, label);
    return [{ label, offset: fn.offset, original: Buffer.from(buf.subarray(fn.offset, fn.offset + fn.size)),
      patched: Buffer.concat([body, Buffer.alloc(fn.size - body.length, OP.AsyncBreakCheck)]) }, ...(header ? [header] : [])];
  };
  const prologue = Buffer.concat([
    ins(OPG.CreateClosure, 4, 2, u16le(fs.index)),
    ins(OPG.Call1, 4, 4, 3),                               // FeedbackSheet.call(params)
    resolvePrologueOriginal.subarray(6, 14),                // collapsedSectionIds; r1 = undefined
  ]);
  const literals = { ...bellLayout, sectionShape, sectionValues };
  let edits, titles;
  try {
    edits = [
      ...whole('recencyOf: global.sorted ? last message : official recency', recency, recencyLiveBody(g)),
      { label: 'SidebarSectionsView.resolve: sections <- FeedbackSheet.call(params)', offset: resolve.offset + 18,
        original: Buffer.from(resolvePrologueOriginal),
        patched: Buffer.concat([prologue, Buffer.alloc(resolvePrologueOriginal.length - prologue.length, OP.AsyncBreakCheck)]) },
      { label: 'toggleSectionCollapsed: fold any id', offset: toggle.offset + toggleCheckRel,
        original: Buffer.from(TOGGLE_CHECK_ORIGINAL), patched: hex('ae 07 7e') },
      ...whole('SearchButton: FeedbackSheet(props, 1)', search, searchButtonLiveBody(fs.index)),
    ];
    titles = {};
    for (const [lang, list] of Object.entries(LIST_GROUP_TITLES)) {
      titles[lang] = whole(`FeedbackSheet -> ${lang} list arrangement`, fs,
        feedbackSheetLiveBody({ g, selfIndex: fs.index, modules, titles: list, literals }));
    }
  } catch {
    return null;
  }
  return { edits, titles, modules };
}

/** Function header fields (large headers only, as every function used here has one). */
function functionHeader(buf, L, index) {
  const a = L.fhOff + 12 * index;
  const w1 = buf.readUInt32LE(a), w2 = buf.readUInt32LE(a + 4), flags = buf[a + 11];
  if (flags & 0x20) {
    const large = ((w1 & 0xffffff) | (((w2 >>> 14) & 0xff) << 24)) >>> 0;
    const u = o => buf.readUInt32LE(large + o);
    // LargeFunctionHeader: one uint32 per field up to FrameSize, then uint8 ReadCacheSize,
    // WriteCacheSize, NumCacheNewObject, PrivateNameCacheSize and the flags.
    return { params: u(4), size: u(12), numRegs: u(20), nonPtrRegs: u(24), frame: u(28),
      readCache: buf[large + 32], writeCache: buf[large + 33], cacheAt: large + 32, large: true };
  }
  // Small header third word: FrameSize:8, ReadCacheSize:8, WriteCacheSize:6 (+2 flag bits), flags.
  return { params: (w1 >>> 25) & 31, size: w2 & 0x3fff, numRegs: (w2 >>> 22) & 31, nonPtrRegs: (w2 >>> 27) & 31, frame: buf[a + 8],
    readCache: buf[a + 9], writeCache: buf[a + 10] & 0x3f, cacheAt: a + 9, large: false };
}

/**
 * Header edit raising function `index`'s ReadCacheSize / WriteCacheSize to at least what a new
 * body uses (`body.readCacheSize` / `body.writeCacheSize` from assembler()), or null when the
 * official sizes already cover it. Hermes sizes CodeBlock's property caches from these fields.
 */
export function cacheSizeEdit(buf, L, index, body, label) {
  const h = functionHeader(buf, L, index);
  const needRead = body.readCacheSize || 0, needWrite = body.writeCacheSize || 0;
  if (needRead <= h.readCache && needWrite <= h.writeCache) return null;
  if (needRead > 255 || needWrite > (h.large ? 255 : 63)) throw new Error(`${label}: property cache too large`);
  const original = Buffer.from(buf.subarray(h.cacheAt, h.cacheAt + 2));
  const patched = Buffer.from(original);
  patched[0] = Math.max(h.readCache, needRead);
  patched[1] = h.large ? Math.max(h.writeCache, needWrite) : (original[1] & 0xc0) | Math.max(h.writeCache, needWrite);
  return { label: `${label}: property cache sizes`, offset: h.cacheAt, original, patched };
}

/** Applies (or verifies) list sort edits in place; mirrors HermesPatcher.applyListSortEdits. */
export function applyListSortEdits(buffer, edits) {
  const out = Buffer.from(buffer);
  for (const e of edits) {
    const original = Buffer.from(e.original, e.original instanceof Buffer ? undefined : 'hex');
    const patched = Buffer.from(e.patched, e.patched instanceof Buffer ? undefined : 'hex');
    if (!out.subarray(e.offset, e.offset + original.length).equals(original)) throw new Error(`list sort anchor differs at ${e.offset}`);
    patched.copy(out, e.offset);
  }
  const sha1 = crypto.createHash('sha1').update(out.subarray(0, out.length - 20)).digest();
  sha1.copy(out, out.length - 20);
  return out;
}

// ---------------------------------------------------------------------------
// rokbot.3b: the "sort by last message" bell as a real RN header button.
//
// On Android the Bot list header row is drawn by HomeScreen as JSX:
//   <>{showSearchInHeader ? <SearchButton onPress={onSearch}/> : null}<NewChatMenuButton/></>
// (useHomeBarButtons only feeds the iOS native navigation bar). SearchButton (fn
// "SearchButton", 263/267 bytes, used only there) renders a toolbar SandButton with a
// CursorIcon. The bell is added in that row as one more toolbar SandButton, so RN
// lays it out with the same metrics as Search and "+": it never floats over the
// list. In place, size preserving, every original byte checked first.

const HOME_BELL_LABEL_OFF = 'sort';
const HOME_BELL_LABEL_ON = 'sorted';
const HOME_BELL_TONE = 'primary';
const HOME_BELL_COLOR_ON = '#C27400';   // copper; CursorIcon's `color` wins over `tone`
const HOME_BELL_ICON = 'bell';

const BELL_PROFILES = {
  263: {
    homeSize: 11585,
    homeHeaderRel: 7489,
    homeHeaderEnd: 7525,
    homeHeaderOriginal: hex('9457b2222844585681b63b330c434554338abba70133300d06fd52334c006f5758045433'),
    searchButtonOriginal: hex(
      '3403003b02030044020200038b000693016e0402010089020144060201cb3b02030144020202f86c02020144070203305e020400d50a02075e05' +
      '0401ae2102025b0100007ebe05006e020701029700610400078b0001610400021005025e0704023d02480902042e00440809059c9002d7276e02' +
      '080902d30a07025e090402ae2e3b02030444080206b63b020303440702070b0202be22000025c105006f02080107028b000261040002100902' +
      '5e020403d51202065e020404d50a02055e020405ae443b07030444080706b63b030302440703082501037424eb0f5203050152030602520309' +
      '036f03080107038b0003610400068b0004610400058b0005610400031002037602'),
    iconColorShape: 9325,
    iconColorLit: 152593,
    searchLabelLit: 376446,
    searchIconShape: 8894,
    searchIconLit: 377125,
    toolbarButtonShape: 9332,
    toolbarButtonLit: 4075,
    showSearchShape: 11732,
    anyTwoValues: 64774,
    anyTwoTag: 0x01,
    buildHeader: (sid, showSearchShape, anyTwoValues) => Buffer.concat([
      ins(OPB.GetByIdShort, 88, 86, 129, sid.jsx),
      hex('3b 33 0c 43'),
      hex('45 54 33 8a bb a7'),
      ins(OPB.NewObjectWithBuffer, 51, u16le(showSearchShape), u16le(anyTwoValues)),
      ins(OPB.PutOwnBySlotIdx, 51, 40, 0),
      ins(OPB.PutOwnBySlotIdx, 51, 76, 1),
      hex('6f 57 58 04 54 33'),
    ]),
  },
  267: {
    homeSize: 12357,
    homeHeaderRel: 7867,
    homeHeaderEnd: 7907,
    homeHeaderOriginal: hex('9450b2264e445a5885b53b560b454559568e8b5c0256920d0000b3060100525649006f505a045956'),
    searchButtonOriginal: hex(
      '3403003b02030044020200088b000693016e0402010089020144060201cb3b02030144020202f76c02020144070203335e020400d50a02075e05' +
      '0401ae2102025e010000d6fa05006e020701029700610400078b0001610400021005025e0704023d02480902043100440809059f90021d296e02' +
      '080902d30a07025e090402ae2e3b02030444080206b53b020303440702070702026624000081fd05006f02080107028b000261040002100902' +
      '5e020403d51202065e020404d50a02055e020405ae483b07030444080706b53b03030244070308250203252600001aea05005203050152030602520309' +
      '036f03080107038b0003610400068b0004610400058b0005610400031002037602'),
    iconColorShape: 9758,
    iconColorLit: 148164,
    searchLabelLit: 391894,
    searchIconShape: 9318,
    searchIconLit: 392577,
    toolbarButtonShape: 9765,
    toolbarButtonLit: 387610,
    showSearchShape: 12487,
    anyTwoValues: 11,
    anyTwoTag: 0x02,
    buildHeader: (sid, showSearchShape, anyTwoValues) => Buffer.concat([
      ins(OPB.GetByIdShort, 90, 88, 133, sid.jsx),
      hex('3b 56 0b 45'),
      ins(OPB.GetById, 89, 86, 142, u16le(sid.SearchButton)),
      ins(OPB.NewObjectWithBuffer, 86, u16le(showSearchShape), u16le(anyTwoValues)),
      ins(OPB.PutOwnBySlotIdx, 86, 78, 0),
      ins(OPB.PutOwnBySlotIdx, 86, 73, 1),
      hex('6f 50 5a 04 59 56'),
    ]),
  },
};

const OPB = {
  NewObjectWithBuffer: 1, NewArray: 8, GetParentEnvironment: 52, LoadFromEnvironment: 59, GetByIdShort: 68,
  GetById: 69, PutOwnBySlotIdx: 82, DefineOwnInDenseArray: 90, Call1: 108, Call2: 110, Call3: 111, Ret: 118,
  CreateClosureLongIndex: 133, LoadParam: 137, LoadConstUInt8: 139, LoadConstString: 144, LoadConstUndefined: 147, JmpFalse: 178,
};

function homeBellAnchors(buf, L) {
  const wanted = new Set(['SearchButton', 'HomeScreen', HOME_BELL_ICON, HOME_BELL_LABEL_OFF, HOME_BELL_LABEL_ON,
    HOME_BELL_TONE, HOME_BELL_COLOR_ON, 'isSelected', 'onPress', 'useLingui', '_', 'jsx', 'CursorIcon', 'SandButton']);
  const ids = findStringIds(buf, L, wanted);
  const sid = {};
  for (const name of wanted) {
    if (ids.get(name).length !== 1) return { error: `string "${name}" not found exactly once` };
    sid[name] = ids.get(name)[0];
    if (sid[name] >= 65536) return { error: `string "${name}" needs a long index` };
  }
  for (const name of ['onPress', 'useLingui', '_', 'jsx', 'CursorIcon', 'SandButton']) {
    if (sid[name] >= 256) return { error: `string "${name}" needs GetById` };
  }
  const search = findUniqueFunction(buf, L, 'SearchButton', Object.keys(BELL_PROFILES).map(Number));
  if (!search) return { error: 'SearchButton not found exactly once' };
  const P = BELL_PROFILES[search.size];
  const home = findUniqueFunction(buf, L, 'HomeScreen', P.homeSize);
  if (!home) return { error: 'HomeScreen not found exactly once' };
  const idShape = findShapeByKeys(buf, L, ['id']);
  if (idShape === null) return { error: '{id} shape not found' };
  const bellLayout = {
    idShape,
    iconColorShape: P.iconColorShape,
    iconColorLit: P.iconColorLit,
    searchLabelLit: P.searchLabelLit,
    searchIconShape: P.searchIconShape,
    searchIconLit: P.searchIconLit,
    toolbarButtonShape: P.toolbarButtonShape,
    toolbarButtonLit: P.toolbarButtonLit,
  };
  return { sid, search, home, profile: P, bellLayout };
}

/** The bell + search body for SearchButton; `rel` gives the label/tone instruction offsets. */
function searchButtonBody(sid, noopIndex, bellLayout, { label = HOME_BELL_LABEL_OFF, color = null } = {}) {
  const parts = [];
  const rel = {};
  let pos = 0;
  const emit = (b, name) => { if (name) rel[name] = pos; parts.push(b); pos += b.length; };
  // r1 = undefined, r3 = env, r7 = i18n._, r8 = jsx, r9 = CursorIcon, r6 = no-op, r3 <- SandButton.
  emit(ins(OPB.GetParentEnvironment, 3, 0));
  emit(ins(OPB.LoadConstUndefined, 1));
  emit(ins(OPB.LoadFromEnvironment, 2, 3, 1));
  emit(ins(OPB.GetByIdShort, 2, 2, 2, sid.useLingui));
  emit(ins(OPB.Call1, 2, 2, 1));                                 // useLingui() (always: hook order is fixed)
  emit(ins(OPB.GetByIdShort, 7, 2, 3, sid._));
  emit(ins(OPB.LoadFromEnvironment, 2, 3, 4));
  emit(ins(OPB.GetByIdShort, 8, 2, 6, sid.jsx));
  emit(ins(OPB.LoadFromEnvironment, 2, 3, 3));
  emit(ins(OPB.GetByIdShort, 9, 2, 7, sid.CursorIcon));
  emit(ins(OPB.CreateClosureLongIndex, 6, 3, u32le(noopIndex)));
  emit(ins(OPB.LoadFromEnvironment, 2, 3, 2));
  emit(ins(OPB.GetByIdShort, 3, 2, 8, sid.SandButton));
  // bell icon + button -> r5
  emit(ins(OP.NewObjectWithBufferLong, 2, u32le(bellLayout.iconColorShape), u32le(bellLayout.iconColorLit)));
  emit(ins(OPB.LoadConstString, 4, u16le(sid[HOME_BELL_ICON])));
  emit(ins(OPB.PutOwnBySlotIdx, 2, 4, 0));                       // name = 'bell'
  emit(ins(OPB.LoadConstUndefined, 4));
  emit(ins(OPB.PutOwnBySlotIdx, 2, 4, 1));                       // variant = undefined (the literal has null)
  emit(ins(OPB.LoadConstUInt8, 4, 20));
  emit(ins(OPB.PutOwnBySlotIdx, 2, 4, 2));                       // size = 20 (as the Search icon)
  emit(color ? Buffer.from([OPB.LoadConstUndefined, 4, OP.AsyncBreakCheck, OP.AsyncBreakCheck])
    : ins(OPB.LoadConstString, 4, u16le(sid[HOME_BELL_TONE])), 'tone');
  emit(ins(OPB.PutOwnBySlotIdx, 2, 4, 3));                       // tone: 'primary' (off) / undefined (on: tone wins over color)
  emit(color ? ins(OPB.LoadConstString, 4, u16le(sid[color]))
    : Buffer.from([OPB.LoadConstUndefined, 4, OP.AsyncBreakCheck, OP.AsyncBreakCheck]), 'color');
  emit(ins(OPB.PutOwnBySlotIdx, 2, 4, 4));                       // color: undefined (off) / copper (on)
  emit(ins(OPB.Call3, 2, 8, 1, 9, 2));                           // <CursorIcon .../>
  emitNewObjectWithBuffer(emit, 4, bellLayout.toolbarButtonShape, bellLayout.toolbarButtonLit);
  emit(ins(OPB.LoadConstString, 5, u16le(sid[label])), 'label');
  emit(ins(OPB.PutOwnBySlotIdx, 4, 5, 1));                       // accessibilityLabel
  emit(ins(OPB.PutOwnBySlotIdx, 4, 6, 2));                       // onPress = no-op
  emit(ins(OPB.PutOwnBySlotIdx, 4, 2, 3));                       // icon
  emit(ins(OPB.Call3, 5, 8, 1, 3, 4));                           // r5 = <SandButton .../>
  // search (only when the layout shows Search in the header)
  emit(ins(OPB.LoadParam, 2, 1));
  emit(ins(OPB.GetById, 4, 2, 0, u16le(sid.isSelected)));
  const jf = pos;
  emit(Buffer.from([OPB.JmpFalse, 0, 4]));
  emit(ins(OPB.GetByIdShort, 6, 2, 1, sid.onPress));
  emit(ins(OP.NewObjectWithBufferLong, 2, u32le(bellLayout.idShape), u32le(bellLayout.searchLabelLit)));
  emit(ins(OPB.Call2, 2, 7, 1, 2));                              // i18n._({id:'A1taO8'})
  emitNewObjectWithBuffer(emit, 4, bellLayout.toolbarButtonShape, bellLayout.toolbarButtonLit);
  emit(ins(OPB.PutOwnBySlotIdx, 4, 2, 1));
  emit(ins(OPB.PutOwnBySlotIdx, 4, 6, 2));
  emit(ins(OP.NewObjectWithBufferLong, 2, u32le(bellLayout.searchIconShape), u32le(bellLayout.searchIconLit)));
  emit(ins(OPB.Call3, 2, 8, 1, 9, 2));
  emit(ins(OPB.PutOwnBySlotIdx, 4, 2, 3));
  emit(ins(OPB.Call3, 2, 8, 1, 3, 4));                           // r2 = original Search button
  emit(ins(OPB.NewArray, 4, u16le(2)));
  emit(ins(OPB.DefineOwnInDenseArray, 4, 5, 0));
  emit(ins(OPB.DefineOwnInDenseArray, 4, 2, 1));
  emit(ins(OPB.Ret, 4));                                         // [bell, search]
  const only = pos;
  emit(ins(OPB.Ret, 5));                                         // bell
  const body = Buffer.concat(parts);
  body[jf + 1] = only - jf;
  return { body, rel };
}

/**
 * Adds the list-sort bell to the Bot list header (see above). Input must be
 * applyConnectionEntry() output (its no-op onPress is reused). Returns
 * { buffer, applied, reason, edits }; the input is never mutated.
 */
export function applyHomeBarBell(hbcBuffer) {
  const skip = reason => ({ buffer: hbcBuffer, applied: false, reason, edits: [] });
  const L = parseLayout(hbcBuffer);
  if (!L) return skip('not a Hermes v98 bytecode file');
  const buf = Buffer.from(hbcBuffer);
  const a = homeBellAnchors(buf, L);
  if (a.error) return skip(a.error);
  const { sid, search, home, profile: P, bellLayout } = a;
  const expectAt = (abs, bytes) => buf.subarray(abs, abs + bytes.length).equals(bytes);

  if (!expectAt(search.offset, P.searchButtonOriginal)) return skip('SearchButton bytes differ');
  if (!expectAt(home.offset + P.homeHeaderRel, P.homeHeaderOriginal)) return skip('HomeScreen header bytes differ');
  // The literals the new code reuses, as SearchButton itself uses them.
  if (!expectAt(search.offset + 62, Buffer.concat([Buffer.from([OP.NewObjectWithBufferLong, 2]), u32le(bellLayout.idShape), u32le(bellLayout.searchLabelLit)]))) return skip('search label literal moved');
  if (!expectAt(search.offset + 147, Buffer.concat([Buffer.from([OP.NewObjectWithBufferLong, 2]), u32le(bellLayout.searchIconShape), u32le(bellLayout.searchIconLit)]))) return skip('search icon literal moved');
  const expectedToolbarIns = (bellLayout.toolbarButtonShape < 65536 && bellLayout.toolbarButtonLit < 65536)
    ? Buffer.concat([Buffer.from([OPB.NewObjectWithBuffer, 3]), u16le(bellLayout.toolbarButtonShape), u16le(bellLayout.toolbarButtonLit)])
    : Buffer.concat([Buffer.from([OP.NewObjectWithBufferLong, 3]), u32le(bellLayout.toolbarButtonShape), u32le(bellLayout.toolbarButtonLit)]);
  if (!expectAt(search.offset + 213, expectedToolbarIns)) return skip('toolbar button literal moved');
  // {name,variant,size,tone,color,weight} values: null x5, 'medium' (SandBarItemPill +346 uses it the same way).
  const medium = findStringIds(buf, L, new Set(['medium'])).get('medium');
  if (medium.length !== 1 || medium[0] >= 65536 || !expectAt(L.lvOff + bellLayout.iconColorLit, Buffer.concat([hex('05 51'), u16le(medium[0])]))) {
    return skip('icon colour literal differs');
  }
  const showSearchKeys = shapeKeys(buf, L, P.showSearchShape);
  if (!showSearchKeys || showSearchKeys.join() !== 'isSelected,onPress') return skip('showSearch shape differs');
  if (buf[L.lvOff + P.anyTwoValues] !== P.anyTwoTag) return skip('two-value literal differs');
  // The no-op onPress left by applyConnectionEntry (LoadConstUndefined r0; Ret r0; AsyncBreakCheck...).
  const settings = findUniqueFunction(buf, L, 'SettingsSheet', Object.keys(SETTINGS_PROFILES).map(Number));
  if (!settings) return skip('SettingsSheet not found exactly once');
  const sp = SETTINGS_PROFILES[settings.size];
  const noopIndex = buf.readUInt32LE(settings.offset + sp.onPressIdxAt);
  const noop = functionInfo(buf, L, noopIndex);
  if (!expectAt(noop.offset, Buffer.concat([hex('93 00 76 00'), Buffer.alloc(noop.size - 4, OP.AsyncBreakCheck)]))) {
    return skip('no-op onPress not found (applyConnectionEntry first)');
  }

  const { body } = searchButtonBody(sid, noopIndex, bellLayout);
  if (body.length > search.size) return skip('bell body does not fit');
  const header = P.buildHeader(sid, P.showSearchShape, P.anyTwoValues);
  if (header.length > P.homeHeaderEnd - P.homeHeaderRel) return skip('header block does not fit');

  const edits = [];
  const write = (label, abs, bytes) => { bytes.copy(buf, abs); edits.push(label); };
  write('HomeScreen: always render SearchButton {isSelected: search in header, onPress}', home.offset + P.homeHeaderRel,
    Buffer.concat([header, Buffer.alloc(P.homeHeaderEnd - P.homeHeaderRel - header.length, OP.AsyncBreakCheck)]));
  write('SearchButton: bell toolbar button (+ the original Search button)', search.offset,
    Buffer.concat([body, Buffer.alloc(search.size - body.length, OP.AsyncBreakCheck)]));

  const sha1 = crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest();
  sha1.copy(buf, buf.length - 20);
  return { buffer: buf, applied: true, reason: 'list sort bell in the Bot list header', edits };
}

export const HOME_BELL = { labelOff: HOME_BELL_LABEL_OFF, labelOn: HOME_BELL_LABEL_ON, colorOn: HOME_BELL_COLOR_ON };

export const CONNECTION_ENTRY_LABELS = { zh: CONNECTION_LABEL_ZH, enSuffix: CONNECTION_LABEL_EN_SUFFIX };

/**
 * Enables the Routine detail Webhook group (URL / Secret / Header) when paired with a
 * self-hosted Host by rewriting AutomationsService.webhookCredential's inner generator
 * (`?anon_0_webhookCredential`) in place so it routes via `this.gateway.call("webhookCredential", arg)`
 * instead of gating on `this.source.kind === "server" && this.routes.isServerRouted(arg.agentId)`.
 */
export function applyRoutineWebhook(hbcBuffer) {
  const skip = reason => ({ buffer: hbcBuffer, applied: false, reason, edits: [] });
  const L = parseLayout(hbcBuffer);
  if (!L) return skip('not a supported HBC v98 bundle');

  const wantStrings = [
    '?anon_0_webhookCredential',
    'source',
    'kind',
    'routes',
    'isServerRouted',
    'agentId',
    'webhookCredential',
    'gateway',
    'call',
  ];
  const ids = findStringIds(hbcBuffer, L, new Set(wantStrings));
  const sid = {};
  for (const name of wantStrings) {
    const list = ids.get(name);
    if (!list || list.length !== 1) return skip(`string ${name} not uniquely resolved`);
    sid[name] = list[0];
  }
  for (const shortKey of ['source', 'kind', 'routes', 'agentId', 'call']) {
    if (sid[shortKey] > 0xff) return skip(`string ${shortKey} exceeds uint8 operand`);
  }
  for (const u16Key of ['isServerRouted', 'webhookCredential', 'gateway']) {
    if (sid[u16Key] > 0xffff) return skip(`string ${u16Key} exceeds uint16 operand`);
  }

  const fns = findFunctions(hbcBuffer, L, new Map([[sid['?anon_0_webhookCredential'], 'fn']])).get('fn') || [];
  const candidates = fns.filter(f => f.size === 484);
  if (candidates.length !== 1) return skip(`?anon_0_webhookCredential (484B) not uniquely resolved (${candidates.length})`);
  const fn = candidates[0];

  const origBytes = Buffer.from([
    68, 12, 11, 2, sid.source,                                  // @260 GetByIdShort r12, r11, 2, "source"
    68, 14, 12, 3, sid.kind,                                    // @265 GetByIdShort r14, r12, 3, "kind"
    213, 70, 14, 8,                                             // @270 JStrictNotEqual +70, r14, r8 ("server")
    68, 15, 11, 4, sid.routes,                                  // @274 GetByIdShort r15, r11, 4, "routes"
    69, 14, 15, 5, ...u16le(sid.isServerRouted),                // @279 GetById r14, r15, 5, "isServerRouted"
    68, 11, 13, 6, sid.agentId,                                 // @285 GetByIdShort r11, r13, 6, "agentId"
    110, 11, 14, 15, 11,                                        // @290 Call2 r11, r14, r15, r11
    178, 45, 11,                                                // @295 JmpFalse +45, r11
    57, 1, 5, 5,                                                // @298 StoreNPToEnvironment r1, 5, r5
    69, 11, 12, 7, ...u16le(sid.webhookCredential),             // @302 GetById r11, r12, 7, "webhookCredential"
    110, 12, 11, 12, 13,                                        // @308 Call2 r12, r11, r12, r13
  ]);
  const actual = hbcBuffer.subarray(fn.offset + 260, fn.offset + 313);
  if (!actual.equals(origBytes)) return skip('?anon_0_webhookCredential @260..@313 bytes mismatch');

  const patchedBytes = Buffer.from([
    69, 12, 11, 2, ...u16le(sid.gateway),                       // @260 GetById r12, r11, 2, "gateway"
    178, 74, 12,                                                // @266 JmpFalse +74, r12 (-> @340 return undefined)
    68, 11, 12, 3, sid.call,                                    // @269 GetByIdShort r11, r12, 3, "call"
    144, 14, ...u16le(sid.webhookCredential),                   // @274 LoadConstString r14, "webhookCredential"
    57, 1, 5, 5,                                                // @278 StoreNPToEnvironment r1, 5, r5 (tryState=1)
    111, 12, 11, 12, 14, 13,                                    // @282 Call3 r12, r11, r12, r14, r13
    174, 25,                                                    // @288 Jmp +25 (-> @313 yield r12)
    ...new Array(23).fill(OP.AsyncBreakCheck),                  // @290..@313 padding
  ]);

  const buf = Buffer.from(hbcBuffer);
  patchedBytes.copy(buf, fn.offset + 260);
  const sha1 = crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest();
  sha1.copy(buf, buf.length - 20);
  return {
    buffer: buf,
    applied: true,
    reason: 'AutomationsService.webhookCredential routed via gateway.call',
    edits: ['AutomationsService.webhookCredential: gateway.call("webhookCredential", arg)'],
  };
}

/**
 * Rebrands the pinned recipe outputs (unpaired.hbc + gateway-template.hbc) and
 * keeps gateway-template.json's templateSha256 in sync so the on-device
 * HermesPatcher accepts the patched template. Also adds the rokbot.3
 * Connection & Diagnostics row and publishes the list sort edits in the JSON.
 */
export function rebrandPinnedHermesResources(pinned) {
  const unpaired = applySettingsRebrand(pinned.unpairedHbc);
  const template = applySettingsRebrand(pinned.gatewayTemplateHbc);
  if (!unpaired.applied || !template.applied) {
    return {
      ...pinned,
      settingsRebrand: {
        applied: false,
        reason: unpaired.applied ? `gateway-template: ${template.reason}` : `unpaired: ${unpaired.reason}`,
        edits: [],
      },
    };
  }
  const unpairedConn = applyConnectionEntry(unpaired.buffer);
  const templateConn = applyConnectionEntry(template.buffer);
  const connApplied = unpairedConn.applied && templateConn.applied;
  // rokbot.5: the rokbot section (both bundles or neither, so paired and unpaired sheets match).
  const unpairedMenu = connApplied ? applySettingsMenu(unpairedConn.buffer) : { applied: false, reason: 'connection entry not applied', edits: [] };
  const templateMenu = connApplied ? applySettingsMenu(templateConn.buffer) : { applied: false, reason: 'connection entry not applied', edits: [] };
  const menuApplied = unpairedMenu.applied && templateMenu.applied;
  const unpairedOut = connApplied ? (menuApplied ? unpairedMenu.buffer : unpairedConn.buffer) : unpaired.buffer;
  const templateBase = menuApplied ? templateMenu.buffer : templateConn.buffer;
  // The header bell only matters in the paired bundle (generated from the template).
  const templateBell = connApplied ? applyHomeBarBell(templateBase) : { applied: false, reason: 'connection entry not applied', edits: [] };
  const templateBellOut = connApplied ? (templateBell.applied ? templateBell.buffer : templateBase) : template.buffer;
  const templateWebhook = applyRoutineWebhook(templateBellOut);
  const templateOut = templateWebhook.applied ? templateWebhook.buffer : templateBellOut;
  const live = connApplied && templateBell.applied ? listSortEdits(templateOut) : null;

  const oldSha = pinned.gatewayMeta.templateSha256;
  const newSha = crypto.createHash('sha256').update(templateOut).digest('hex');
  const jsonText = pinned.gatewayTemplateJson.toString('utf8');
  if (!oldSha || jsonText.split(oldSha).length !== 2) {
    return { ...pinned, settingsRebrand: { applied: false, reason: 'templateSha256 not found in gateway-template.json', edits: [] } };
  }
  let gatewayTemplateJson = Buffer.from(jsonText.replace(oldSha, newSha), 'utf8');
  if (live) {
    const meta = JSON.parse(gatewayTemplateJson.toString('utf8'));
    const wire = list => list.map(e => ({ offset: e.offset, original: e.original.toString('hex'), patched: e.patched.toString('hex') }));
    // rokbot.5b: always applied to the paired bundle (`edits` plus one titles set); the mode is
    // switched at run time by the bell (see listSortEdits).
    meta.listSort = {
      field: LIST_SORT_FIELD,
      live: 1,
      mode: LIST_MODE_ID,
      groups: LIST_GROUP_IDS,
      edits: wire(live.edits),
      titles: Object.fromEntries(Object.entries(live.titles).map(([k, v]) => [k, wire(v)])),
    };
    gatewayTemplateJson = Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  }
  return {
    unpairedHbc: unpairedOut,
    gatewayTemplateHbc: templateOut,
    gatewayTemplateJson,
    gatewayMeta: { ...pinned.gatewayMeta, templateSha256: newSha },
    settingsRebrand: {
      applied: true,
      reason: unpaired.reason,
      edits: unpaired.edits,
      connectionEntry: {
        applied: connApplied,
        reason: connApplied ? unpairedConn.reason : (unpairedConn.applied ? `gateway-template: ${templateConn.reason}` : `unpaired: ${unpairedConn.reason}`),
        edits: connApplied ? unpairedConn.edits : [],
      },
      settingsMenu: {
        applied: menuApplied,
        reason: menuApplied ? unpairedMenu.reason : (unpairedMenu.applied ? `gateway-template: ${templateMenu.reason}` : `unpaired: ${unpairedMenu.reason}`),
        edits: menuApplied ? unpairedMenu.edits : [],
      },
      homeBell: { applied: templateBell.applied, reason: templateBell.reason, edits: templateBell.edits },
      routineWebhook: { applied: templateWebhook.applied, reason: templateWebhook.reason, edits: templateWebhook.edits },
      listSort: { available: Boolean(live), live: Boolean(live), edits: live ? live.edits.length : 0, modules: live ? live.modules : null },
    },
  };
}
