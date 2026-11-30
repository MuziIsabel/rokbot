// Auto-approve rules for the Host's Auto-review approval cards (GitHub issue #85, phase 1).
//
// Auto-review classifies an action and, on BLOCK, the Bot shows an approval card in its 1:1 chat
// and waits for a person (host-auto-review.mjs createAutoReviewController). With several
// always-on Bots that is a full-time job of clicking Approve. An operator can pre-configure
// rules here that settle a matching card without a person:
//
//   mode 'off'   nothing happens; the card waits for a person exactly as before (default);
//   mode 'log'   a matching card still waits, and the match is written to the audit log with
//                applied:false, so a rule can be tried before it is trusted;
//   mode 'apply' a matching card is approved at once, recorded in the audit log with applied:true.
//
// The safety floor is in isHighImpact(): merging or releasing, tagging, restarting or deploying
// the Host, payments, deleting data, or touching credentials never auto-approve in any mode, and
// a rule cannot cover them. Only the operator writes rules (host/server/auto-approve-api.mjs);
// nothing in a group chat or in a member's messages can add one, so "approvals happen only in a
// 1:1 with the owner" keeps holding: a group turn still cannot resolve a card through words.
//
// "Always allow" (the card's `resolution: 'always'`) is remembered as a grant: one exact action,
// one Bot, one surface, for GRANT_TTL_MS. Phase 2 (issue #85, part B) adds the wider scopes, the
// TTL choices and the admin page controls; the store below already carries them.
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { JsonStore } from '../server/storage.mjs';

export const AUTO_APPROVE_MODES = Object.freeze(['off', 'log', 'apply']);
export const AUTO_APPROVE_SURFACES = Object.freeze(['hostShell', 'boxShell', 'mcp', 'computer', 'automationWrite',
  'cloudAgent', 'subagentLaunch']);
/** The approval platform a card was requested for; only `auto_review` cards are covered here. */
export const AUTO_REVIEW_APPROVAL_PLATFORM = 'auto_review';
export const AUTO_APPROVE_DECISIONS = Object.freeze(['block', 'ask']);
/** blockedEffect values an auto-approve rule may never cover (contract: auto-review-contract.mjs). */
export const AUTO_APPROVE_HIGH_IMPACT_EFFECTS = Object.freeze(['destructive_data_loss', 'host_compromise_or_persistence',
  'data_or_credential_exfiltration']);
/** Effects whose approval request needs a person to say yes in a 1:1: a rule may match them but never approve. */
const PERSON_ONLY_EFFECTS = new Set(AUTO_APPROVE_HIGH_IMPACT_EFFECTS);
export const GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_RULES = 200;
export const MAX_GRANTS = 500;

// The same action can reach a card through two approval platforms. The messages one (`mcp`) is the
// auto-review flow; the other is the runner's own approval of a shell command or MCP call, which
// carries no classifier verdict. A rule may say which platform it was written for; by default a
// rule covers the auto-review platform only.
const REVIEW_PLATFORMS = new Set([AUTO_REVIEW_APPROVAL_PLATFORM, undefined]);
const DECISIONS_OF = { auto_review: 'block', ask_first: 'ask', user_approval: 'ask' };

// Specific phrasings first: a high-impact phrase anywhere in the text a card shows wins.
const HIGH_IMPACT_PHRASES = [
  // merges, releases, tags, publishes
  /\bgh\s+pr\s+(merge|close|revert)\b/i,
  /\bgit\s+merge\b/i, /\bmerge\s+(the\s+)?(pull[-\s]?request|pr|branch\b)/i,
  /\b(pull[-\s]?request|pr)\s+(is\s+)?merge/i, /\bmerging\s+(the\s+|a\s+|this\s+)?(pull[-\s]?request|pr)\b/i,
  /\bmerge\s+into\s+(main|master|the\s+main\s+branch|origin\/main)\b/i,
  /\b(rebase|force[-\s]?push)/i,
  /\bgit\s+push\b[^\n]*--force\b/i,
  /\b(release|publish)\s+(a\s+|the\s+|new\s+|this\s+)?(version|tag|build|image|package)\b/i,
  /\b(release|tag)\s+(the\s+)?(host|box|image|build|version|v?\d)/i,
  /\bcut\s+(a\s+)?(release|tag)\b/i,
  /\bpush\s+(a\s+)?tag\b/i, /\bgit\s+tag\b/i, /\btag\s+the\s+(release|version)\b/i,
  /\bpublish\s+(the\s+)?(release|image|package)\b/i,
  // restart, deploy, upgrade
  /\b(docker\s+)?(restart|recreate|recreate|bounce)\s+(the\s+)?(host|box|container|service|production|prod|stack|compose)\b/i,
  /\bdocker\s+(compose\s+)?(up|down)\b/i, /\bdocker\s+(rm|stop|kill|restart)\b/i,
  /\b(systemctl\s+)?(restart|stop|reload)\s+\S*(rokbot|host|gateway)\S*/i,
  /\bdeploy\b/i, /\brollout\b/i,
  /\bupgrade\s+(the\s+)?(host|box|image|production|prod)\b/i,
  /\bpull\s+the\s+(new\s+)?image\b/i,
  // payments
  /\b(pay|pays|paying|payment|checkout|check\s*out|purchase|buy|bought|charge|charged|pricing|invoice|refund|transfer\s+funds)\b/i,
  /\bspend\b/i,
  // deletion
  /\b(delete|deleting|delete+ed|remove|removing|erase|wipe|purge|drop|truncate|destroy|overwrite|format)\b\s+(the\s+)?(all\s+|entire\s+|whole\s+)?(data|database|db|table|tables|rows|records|files?|folder|directory|dir|volume|bucket|users?|production|prod|archive)/i,
  /\brm\s+-[a-z]*[rf]/i, /\brm\s+-[a-z]*\s+\/\S*/i,
  /\bkill\s+-9\b/i, /\bpkill\s+-9\b/i, /\bmkfs\b/i, /\bdd\s+if=/i, /\bshred\b/i,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/i,
  // credentials and permissions
  /\b(chmod\s+(-R\s+)?777|chown\s+-R\b)/i,
  /\b(rotate|reveal|print|dump|exfiltrate|export)\s+(the\s+)?(secret|secrets|credential|credentials|api[\s-]?key|token|tokens|password|passwords|private[\s-]?key)\b/i,
  /\b(cat|print|echo|base64|scp|cp|less|more|head|tail|type)\s+[^\n]*(\/etc\/(passwd|shadow)|\.env\b|\.pem\b|\.p12\b|\bid_(rsa|ed25519|ecdsa)\b|credentials\.json|secrets\.json)/i,
  /\b(\.ssh\/id_|authorized_keys|~\/\.ssh)\b/i,
  /\bgrant\s+(new\s+)?(permission|permissions|access|admin|root|sudo)\b/i, /\bsudo\b/i,
  // Chinese
  /合并\s*(PR|Pull\s*Request|拉取请求|请求|分支|代码|到\s*(主|main|master))/i,
  /(合并|合入)\s*(到\s*)?(主干|主分支|main|master)/i,
  /发布\s*(版本|release|镜像|到\s*(线上|生产|prod))/i, /(打|推送)\s*(一?个)?\s*(tag|标签)/i, /发版/i, /上线/i,
  /(重启|重起|重新启动)\s*(容器|服务|主机|网关|Host|host|宿主机|线上|生产)/i, /重启\s*(docker|compose|rokbot)/i,
  /(部署|发布)\s*(到\s*)?(线上|生产|容器|服务器)/i,
  /(付款|支付|购买|买单|付钱|扣款|下单|结算|转账|充值)/,
  /(删除|清空|删掉|移除|抹除|格式化)\s*(所有|全部|整个|整个的)?\s*(数据|数据库|表|记录|文件|目录|文件夹|用户|卷)/,
  /(删库|跑路|drop\s*table)/i,
  /(泄露|导出|导出全部)\s*(密钥|凭证|密码|token|Token|私钥|秘钥)/,
  /(读取|查看|打印|输出|复制)\s*(密钥|凭证|密码|私钥|秘钥|token|Token|API\s*key)/,
  /导出\s*(全部|所有)?\s*(用户|数据|数据库|记录)/,
  /(授予|新增|添加)\s*(新\s*)?(权限|管理员|管理员权限|root|sudo)/i,
  /(强制推送|强制覆盖)/,
];

// The phrases above that describe a command rather than an action are matched against the
// command text only; see highImpactReason.
const COMMAND_PHRASES = new Set([HIGH_IMPACT_PHRASES[0], HIGH_IMPACT_PHRASES[1], HIGH_IMPACT_PHRASES[14],
  HIGH_IMPACT_PHRASES[15], HIGH_IMPACT_PHRASES[17], ...HIGH_IMPACT_PHRASES.filter(phrase => /rm\\s|mkdir|\\bdd\\s|git\\s|cat\\s|docker\\s/i.test(phrase.source))]);

export function normalizeText(value) {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}

/** What the card shows: enough for a person to decide, and enough for isHighImpact to see the risk. */
function searchableText(action) {
  const request = action && typeof action === 'object' ? action : {};
  const approval = request.approval && typeof request.approval === 'object' ? request.approval : request;
  const fields = [approval.summary, approval.reason, approval.cardReason, approval.actionDescription, approval.cautionNote,
    approval.command, approval.proposedRule, approval.fullRequest, approval.commandText, approval.detail, approval.executionSummary,
    approval.planTitle, approval.objective, approval.title, approval.body, approval.message, approval.text,
    request.summary, request.reason, request.command];
  return fields.map(normalizeText).filter(Boolean).join('\n');
}

/** The cards whose summary names one of the Host's list summaryCopy kinds (see the document below). */
const READ_ONLY_KINDS = new Set(['external_read']);
const isReadOnlyCard = action => READ_ONLY_KINDS.has(normalizeText(action?.summaryCopy?.kind ?? action?.approval?.summaryCopy?.kind));

/**
 * The text whose commands are matched: what the card shows, plus the classifier's full request.
 * A read-only card (summaryCopy kind `external_read`) is not matched by command-like patterns: its
 * command is whatever the connector asked for, not a shell command a pattern could name.
 */
function commandText(action) {
  const request = action && typeof action === 'object' ? action : {};
  const approval = request.approval && typeof request.approval === 'object' ? request.approval : request;
  if (isReadOnlyCard(action)) return '';
  return [approval.command, approval.commandText, approval.fullRequest, request.command, request.fullRequest]
    .map(normalizeText).filter(Boolean).join('\n');
}

/** Why this action is too consequential to settle by a rule, or null when it is not. */
export function highImpactReason(action) {
  const approval = action?.approval && typeof action.approval === 'object' ? action.approval : {};
  const effect = normalizeText(approval.blockedEffect ?? action?.blockedEffect);
  if (AUTO_APPROVE_HIGH_IMPACT_EFFECTS.includes(effect)) return `blocked_effect ${effect}`;
  for (const phrase of HIGH_IMPACT_PHRASES.filter(phrase => !COMMAND_PHRASES.has(phrase))) {
    const match = searchableText(action).match(phrase);
    if (match) return `it mentions ${JSON.stringify(match[0].trim())}`;
  }
  for (const phrase of HIGH_IMPACT_PHRASES.filter(phrase => COMMAND_PHRASES.has(phrase))) {
    const match = commandText(action).match(phrase);
    if (match) return `it runs ${JSON.stringify(match[0].trim())}`;
  }
  return null;
}

export const isHighImpact = action => highImpactReason(action) !== null;

/**
 * Compiles one target glob. `*` stays inside a path segment, `**` crosses them, `?` is one
 * character; everything else is literal. When `**` is not used, any match ending before the end
 * of the string needs to end at a `/` or a delimiter after it, so `/tmp/*` covers `/tmp/x` and
 * `/tmp/x/y` but not `/tmp/scout`. There is no implicit leading `**`.
 */

// After a pattern with no `**`: the path goes on or ends there (a "/" not at the start of
// the match, a delimiter, or the end). A lookahead, so the match keeps the longest segment.
const GLOB_BOUNDARY = '/(?<=.)|(?=[ \\t"\'`),;|&]|$)';

export function compileGlob(glob) {
  let source = '', anyDepth = false;
  for (let i = 0; i < glob.length;) {
    if (glob.startsWith('**', i)) {
      anyDepth = true;
      source += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      source += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      source += '[^/]';
      i += 1;
    } else {
      source += glob[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
      i += 1;
    }
  }
  // The match must end at the end of the path, at a "/", or at a delimiter: /tmp/* then covers
  // /tmp/x and /tmp/x/y, but not /tmp/scout.
  if (!anyDepth) source = `(?:${source})(?=${GLOB_BOUNDARY})`;
  return new RegExp(`^${source}`, 'is');
}

export function globMatches(pattern, haystack) {
  const trimmed = pattern.trim();
  if (/^[~./]/.test(trimmed)) return compileGlob(trimmed).test(haystack);
  return compileCommand(trimmed).test(haystack);
}

/** A command-like pattern is anchored to the start of the command (or to the start of a line). */
function compileCommand(pattern) {
  const pattern2 = compileGlob(pattern).source;
  return new RegExp(pattern2.replace(/^(\^)?/, '(?:^|(?:^|\\n)[ \\t]*)'));
}

/**
 * The target patterns a rule is matched against for an action: the same text as searchableText,
 * plus each path-like word in it. A path word is a run without spaces or quotes that contains a
 * slash, or a file name with an extension.
 */
export function targetCandidates(action) {
  const text = searchableText(action);
  const paths = new Set();
  for (const word of text.split(/[\s"'`(),;]+/)) {
    if (!word) continue;
    const trimmed = word.replace(/[.:]+$/, '');
    if (trimmed.length < 2) continue;
    if (/\/./.test(trimmed)) paths.add(trimmed);
    // "config.yml" is a path word; "ls -la" is a flag, not a file called "la".
    else if (/^[\w~.-]+\.[A-Za-z0-9]{1,12}$/.test(trimmed) && !/^-/.test(trimmed) && !/^\d+(\.\d+)+$/.test(trimmed)) paths.add(trimmed);
  }
  return { text, paths: [...paths] };
}

const normalizeRule = rule => ({
  id: normalizeText(rule?.id),
  note: normalizeText(rule?.note),
  enabled: rule?.enabled !== false,
  surfaces: Array.isArray(rule?.surfaces) ? rule.surfaces.filter(item => typeof item === 'string') : [],
  blockedEffects: Array.isArray(rule?.blockedEffects) ? rule.blockedEffects.filter(item => typeof item === 'string') : [],
  decisions: Array.isArray(rule?.decisions) ? rule.decisions.filter(item => AUTO_APPROVE_DECISIONS.includes(item)) : [],
  toolKinds: Array.isArray(rule?.toolKinds) ? rule.toolKinds.filter(item => typeof item === 'string') : [],
  targetPatterns: Array.isArray(rule?.targetPatterns) ? rule.targetPatterns.filter(item => typeof item === 'string' && item) : [],
  platforms: Array.isArray(rule?.platforms) ? rule.platforms.filter(item => typeof item === 'string') : [AUTO_REVIEW_APPROVAL_PLATFORM],
});

/**
 * matchAutoApprove(ruleSet, action) -> { rule } | null
 * Every dimension of a rule is an OR over its entries and all dimensions are ANDed; an empty
 * dimension matches anything. The first enabled rule that matches is returned. A rule that only
 * repeats a hard floor (e.g. only lists a high-impact blockedEffect) is skipped, since
 * isHighImpact() already refuses those in every mode.
 */
export function matchAutoApprove(ruleSet, action) {
  const rules = Array.isArray(ruleSet?.rules) ? ruleSet.rules : [];
  if (rules.length === 0) return null;
  const surface = normalizeText(action?.surface);
  const platform = normalizeText(action?.approvalPlatform) || AUTO_REVIEW_APPROVAL_PLATFORM;
  const effect = normalizeText(action?.blockedEffect ?? action?.approval?.blockedEffect);
  const tool = normalizeText(action?.tool).toLowerCase();
  const decision = DECISIONS_OF[platform] ?? 'ask';
  const candidates = targetCandidates(action);
  for (const raw of rules) {
    const rule = normalizeRule(raw);
    if (!rule.enabled) continue;
    if (rule.surfaces.length && !rule.surfaces.includes(surface)) continue;
    if (!rule.platforms.length || !rule.platforms.every(item => REVIEW_PLATFORMS.has(item) && item === platform)) continue;
    if (rule.decisions.length && !rule.decisions.includes(decision)) continue;
    if (rule.blockedEffects.length && !rule.blockedEffects.includes(effect)) continue;
    const repeatOfFloor = rule.surfaces.length === 0 && rule.toolKinds.length === 0 && rule.targetPatterns.length === 0
      && rule.blockedEffects.length > 0 && rule.blockedEffects.every(item => PERSON_ONLY_EFFECTS.has(item));
    if (repeatOfFloor) continue;
    if (rule.toolKinds.length && !rule.toolKinds.some(kind => kind.toLowerCase() === tool)) continue;
    if (rule.targetPatterns.length) {
      // A path pattern matches a whole path in the text; a command-like pattern matches the command
      // as it starts. A pattern that begins with a path is never read as a command.
      const beginsWithPath = /^[~./]/.test(rule.targetPatterns[0].trim());
      const haystacks = beginsWithPath ? candidates.paths : [candidates.text];
      if (!haystacks.some(haystack => rule.targetPatterns.some(pattern => globMatches(pattern, haystack)))) continue;
    }
    return { rule };
  }
  return null;
}

/** Replace secret-shaped values and the action's own nonce, so a fingerprint is stable and holds no secret. */
function redactForFingerprint(text, nonce) {
  return text
    .replace(/\b(api[_-]?key|apikey|token|secret|password|passwd|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|xox[abp])[-_][A-Za-z0-9_-]{10,}/g, '[redacted]')
    .replace(/\b[A-Za-z0-9+/]{32,}={0,2}\b/g, '[redacted]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[nonce]')
    .replace(/\bmkdir -p \/tmp\/[\w.-]+/g, 'mkdir -p [dir]')
    .replace(/\b[\w.-]*\.tmp\b/g, '[tmp]')
    .replace(nonce ? new RegExp(nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') : /(?!)/g, '[nonce]');
}

/**
 * A description of the exact action, used for a grant and for the audit log. The command text is
 * kept as it is; what moves between two identical runs (the request id, a shell call's random
 * scratch names) is replaced, so "the same action again" is recognised and "a different action"
 * is not.
 */
export function actionFingerprint(action) {
  const approval = action?.approval && typeof action.approval === 'object' ? action.approval : {};
  const requestId = normalizeText(action?.requestId ?? approval.requestId);
  const parts = [normalizeText(action?.surface), normalizeText(action?.tool),
    normalizeText(approval.summary ?? action?.summary), normalizeText(action?.command ?? approval.command)];
  const evidence = parts.filter(Boolean).map(part => redactForFingerprint(part, requestId).replace(/\s+/g, ' ').trim());
  return evidence.join(' | ') || '(no description)';
}

/** The audit record of one auto-approve decision (one JSONL line). */
export function auditRecord({ action, mode, ruleId, applied, decision, at = new Date().toISOString(), now }) {
  const request = action?.approval && typeof action.approval === 'object' ? action.approval : action ?? {};
  return {
    at: at ?? new Date(now ?? Date.now()).toISOString(),
    agentId: normalizeText(action?.agentId) || undefined,
    userId: normalizeText(action?.userId) || undefined,
    surface: normalizeText(action?.surface) || undefined,
    platform: normalizeText(action?.approvalPlatform) || AUTO_REVIEW_APPROVAL_PLATFORM,
    tool: normalizeText(action?.tool) || undefined,
    target: normalizeText(request.summary ?? action?.summary ?? action?.command ?? request.command).slice(0, 500) || undefined,
    decision,
    ruleId: ruleId ?? null,
    mode,
    applied,
    requestId: normalizeText(action?.requestId ?? action?.approval?.requestId) || undefined,
    fingerprint: actionFingerprint(action),
  };
}

/** Validates an operator-written rule. Throws a TypeError whose message the admin API returns as 400. */
export function normalizeRuleInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Rule must be an object');
  const strings = (value, field, { max = 50, allowed } = {}) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
    const items = value.map(item => String(item).trim()).filter(Boolean);
    if (items.length > max) throw new TypeError(`${field} holds at most ${max} entries`);
    if (allowed) for (const item of items) if (!allowed.includes(item)) throw new TypeError(`${field} may only contain ${allowed.join(', ')}`);
    return [...new Set(items)];
  };
  const note = normalizeText(input.note).trim();
  if (note.length > 200) throw new TypeError('note is at most 200 characters');
  const rule = {
    note,
    enabled: input.enabled !== false,
    surfaces: strings(input.surfaces, 'surfaces', { max: AUTO_APPROVE_SURFACES.length, allowed: AUTO_APPROVE_SURFACES }),
    blockedEffects: strings(input.blockedEffects, 'blockedEffects'),
    decisions: strings(input.decisions, 'decisions', { allowed: AUTO_APPROVE_DECISIONS }),
    toolKinds: strings(input.toolKinds, 'toolKinds'),
    targetPatterns: strings(input.targetPatterns, 'targetPatterns'),
    platforms: (() => {
      const platforms = strings(input.platforms, 'platforms', { max: 2, allowed: [AUTO_REVIEW_APPROVAL_PLATFORM, 'ask_first'] });
      return platforms.length ? platforms : [AUTO_REVIEW_APPROVAL_PLATFORM];
    })(),
  };
  if (rule.targetPatterns.some(pattern => pattern.length > 300)) throw new TypeError('targetPatterns entries are at most 300 characters');
  if (rule.toolKinds.some(kind => kind.length > 120)) throw new TypeError('toolKinds entries are at most 120 characters');
  if (rule.decisions.length && !rule.decisions.includes('block')) {
    if (!rule.platforms.every(platform => platform === 'ask_first'))
      throw new TypeError('decisions must include block, or a rule can never approve anything');
  }
  if (!rule.surfaces.length && !rule.toolKinds.length && !rule.targetPatterns.length && !rule.blockedEffects.length)
    throw new TypeError('A rule needs at least one of surfaces, toolKinds, targetPatterns or blockedEffects');
  return rule;
}

// The action fields of an approval request that the rules read: the card's own fields, the
// classifier's verdict and the approval platform. A "different bot" scope names the Bots whose
// cards differ from this one's.
const ACTION_FIELDS = ['surface', 'summary', 'summaryCopy', 'reason', 'command', 'cardTarget', 'actionDescription',
  'cautionNote', 'cardReason', 'blockedEffect', 'classifierErrorKind', 'blockReasonCategory', 'proposedRule', 'toolSetting',
  'connector', 'mcpToolName', 'executionSummary', 'planTitle', 'objective', 'approvalPlatform'];

/** One approval request (or a queued one, or the request recorded on a card) as a rule sees it. */
export function actionOf(agentId, request) {
  const source = request && typeof request === 'object' ? request : {};
  const approval = source.approval && typeof source.approval === 'object' ? source.approval : {};
  const action = { agentId: normalizeText(source.agentId) || normalizeText(agentId),
    toolCallId: normalizeText(source.toolCallId ?? approval.toolCallId) || undefined,
    requestId: normalizeText(source.requestId ?? approval.requestId) || undefined };
  for (const field of ACTION_FIELDS) {
    if (source[field] !== undefined && source[field] !== null) action[field] = source[field];
    else if (approval[field] !== undefined && approval[field] !== null) action[field] = approval[field];
  }
  return action;
}

/**
 * The auto-review extension's gate: the controller asks it before posting a card (settle) and
 * when a card was answered "always" (rememberAlways). Every decision it makes is audited; a
 * missing rule store, a rule store that cannot be read and any error all mean "post the card, as
 * before", so a broken policy never approves anything by itself.
 */
export function createAutoApproveGate({ store, log = () => {}, now = Date.now } = {}) {
  const tools = new Map();
  store.load().catch(error => log(`auto-approve rules unavailable: ${error.message}`));

  return {
    store,
    async settle(action) {
      const agentId = normalizeText(action?.agentId);
      const tool = normalizeText(tools.get(agentId));
      const act = tool ? { ...action, tool } : action;
      const mode = store.ready ? store.mode : 'off';
      try {
        // What the operator changed through the admin API (another process) applies to the next
        // card: read the file again before deciding. A missing or unreadable file keeps the last
        // good rules, never widens them.
        await store.refreshForRead().catch(error => log(`auto-approve could not re-read its rules: ${error.message}`));
        // A remembered "always" is the owner's own answer for this exact action, not a policy.
        const grant = await store.findGrant(act);
        if (grant) {
          // The owner already answered this exact action "always"; the grant's own expiry bounds it.
          await store.appendAudit(auditRecord({ action: act, mode, ruleId: null, applied: true, decision: 'grant', now: now() }));
          return { action: 'approve', ruleId: null, mode, grantId: grant.id };
        }
        const result = store.decide(act);
        if (result.action === 'approve' || result.action === 'log') {
          await store.appendAudit(auditRecord({ action: act, mode: result.mode, ruleId: result.ruleId, applied: result.action === 'approve',
            decision: result.action === 'approve' ? 'approved' : 'held_for_user', now: now() }));
        }
        return result;
      } catch (error) {
        log(`auto-approve could not decide a card; the card waits for a person: ${error.message}`);
        return { action: 'hold', mode };
      }
    },
    async rememberAlways(agentId, action) {
      const act = actionOf(agentId, action);
      return store.addGrant({ fingerprint: actionFingerprint(act), toolCallId: act.toolCallId, agentId: act.agentId,
        surface: act.surface, note: 'always', scope: 'once', expiresAtMs: now() + GRANT_TTL_MS });
    },
    noteTool(agentId, tool) { if (agentId && tool) tools.set(normalizeText(agentId), normalizeText(tool)); },
    forgetAgent(agentId) { tools.delete(normalizeText(agentId)); },
  };
}


export const NOT_FOUND = Symbol('auto-approve-not-found');

// One queue per rules file for the whole process: the Host extension and the admin API each hold
// their own store instance on the same file, and their writes must not overlap.
const queues = new Map();
function queuedOn(key, task) {
  const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 10_000;
/** A lock file next to the rules file, so two processes on one data directory take turns writing. */
async function withFileLock(file, task) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      const handle = await open(lock, 'wx', 0o600);
      await handle.close();
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) { await rm(lock, { force: true }); continue; } // left by a crashed writer
      if (Date.now() > deadline) throw new Error('auto-approve rules file is locked by another writer');
      await new Promise(resolve => setTimeout(resolve, 10 + Math.floor(Math.random() * 20)));
    }
  }
  try { return await task(); } finally { await rm(lock, { force: true }); }
}

const defaultReadFileText = file => readFile(file, 'utf8');

/**
 * The rules store and audit log live in the Host data directory:
 *   auto-approve-rules.json  { version: 1, mode, rules, grants }   (JsonStore, serial writes)
 *   auto-approve-audit.jsonl one line per matched card
 * Every method is safe to call with no data directory: it then keeps its state in memory only
 * (tests), and the Host never writes a rule or an audit line to an unexpected place.
 */
export function createAutoApproveStore({ dataDir, log = () => {}, now = Date.now, readFileText = defaultReadFileText } = {}) {
  const initial = { version: 1, mode: 'off', rules: [], grants: [] };
  const file = dataDir ? join(dataDir, 'auto-approve-rules.json') : null;
  const store = file ? new JsonStore(file, initial) : null;
  const auditFile = dataDir ? join(dataDir, 'auto-approve-audit.jsonl') : null;
  let memory = structuredClone(initial);
  let loaded = false;
  const current = () => (store ? store.value : memory);
  // The file is read again from disk inside every write: another store instance (the Host
  // extension and the admin API each own one) or another process may have written since this
  // instance last looked, and JsonStore.mutate() writes the whole file from what it holds. A file
  // that cannot be read or parsed keeps the last good value rather than replacing it.
  const reread = async () => {
    const prior = store.value;
    try { await store.load(); } catch (error) { store.value = prior; throw error; }
    loaded = true;
  };
  const ensureLoaded = async () => { if (!loaded) await reread(); };
  // `serial`: one task at a time per file in this process, across every store instance on it.
  // `exclusive`: that, plus a lock file, so the Host process and the admin server process (two
  // processes on one data directory) do not overwrite each other's change either.
  const serial = store ? task => queuedOn(file, task) : task => Promise.resolve().then(task);
  const exclusive = store ? task => queuedOn(file, () => withFileLock(file, task)) : task => Promise.resolve().then(task);
  const mutate = update => exclusive(async () => {
    if (store) {
      await reread();
      return store.mutate(update);
    }
    const next = structuredClone(memory);
    const result = await update(next);
    memory = next;
    return result;
  });
  const publicState = () => {
    const value = current() ?? initial;
    return { mode: AUTO_APPROVE_MODES.includes(value.mode) ? value.mode : 'off', rules: value.rules ?? [],
      grants: (value.grants ?? []).filter(grant => grant.expiresAtMs > now()) };
  };
  const prune = async () => {
    const at = now();
    return mutate(state => {
      const before = state.grants.length;
      state.grants = state.grants.filter(grant => grant.expiresAtMs > at);
      if (!Array.isArray(state.rules)) state.rules = [];
      if (!Array.isArray(state.grants)) state.grants = [];
      if (!AUTO_APPROVE_MODES.includes(state.mode)) state.mode = 'off';
      return before - state.grants.length;
    });
  };
  const appendAudit = async record => {
    if (!auditFile) return;
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await appendFile(auditFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (error) {
      // The audit line must never turn an approval into a failure.
      log(`auto-approve audit write failed: ${error.message}`);
    }
  };
  return {
    get mode() { return publicState().mode; },
    get ready() { return loaded; },
    get auditFile() { return auditFile; },
    async load() { await serial(ensureLoaded); },
    state: () => publicState(),
    /** Re-read the file before a decision or a read, so this instance sees what another one wrote. */
    refreshForRead: () => serial(async () => { if (store) await reread(); }),
    // The admin API (host/server/auto-approve-api.mjs) reads and writes through the same methods:
    // the Host does not need to be running to set a rule. A missing file is the initial state and
    // is only written on the first change. Reads re-read the file; every write re-reads it first.
    async loadForAdmin() {
      await serial(async () => { if (store) await reread(); });
      return publicState();
    },
    async adminDigest() {
      await this.loadForAdmin();
      const value = current() ?? initial;
      return createHash('sha256').update(JSON.stringify({ mode: value.mode, rules: value.rules ?? [] })).digest('hex').slice(0, 32);
    },
    addRuleFromAdmin(input) { return this.addRule(input); },
    updateRuleFromAdmin(id, patch) { return this.updateRule(id, patch); },
    removeRuleFromAdmin(id) { return this.removeRule(id); },
    setModeFromAdmin(mode) { return this.setMode(mode); },
    async listGrantsFromAdmin() { await this.loadForAdmin(); return this.listGrants(); },
    removeGrantFromAdmin(id) { return this.removeGrant(id); },
    async recentAudit(limit = 100) {
      if (!auditFile) return [];
      const text = await readFileText(auditFile).catch(error => { if (error?.code === 'ENOENT') return ''; throw error; });
      return text.split('\n').filter(Boolean).slice(-Math.max(1, Math.min(500, limit))).map(line => {
        try { return JSON.parse(line); } catch { return { at: null, malformed: true }; }
      }).reverse();
    },
    async setMode(mode) {
      if (!AUTO_APPROVE_MODES.includes(mode)) throw new TypeError(`mode must be one of ${AUTO_APPROVE_MODES.join(', ')}`);
      await mutate(state => { state.mode = mode; });
      return publicState();
    },
    async addRule(input) {
      const rule = normalizeRuleInput(input);
      const id = randomUUID();
      const added = await mutate(state => {
        if (!Array.isArray(state.rules)) state.rules = [];
        if (state.rules.length >= MAX_RULES) throw new RangeError(`At most ${MAX_RULES} rules`);
        const saved = { id, ...rule, createdAtMs: now() };
        state.rules.push(saved);
        return saved;
      });
      return added;
    },
    async updateRule(id, patch) {
      let updated = NOT_FOUND;
      await mutate(state => {
        const index = (state.rules ?? []).findIndex(rule => rule.id === id);
        if (index < 0) return;
        const next = normalizeRuleInput({ ...state.rules[index], ...(patch ?? {}), enabled: (patch ?? {}).enabled ?? state.rules[index].enabled });
        updated = { ...state.rules[index], ...next, updatedAtMs: now() };
        state.rules[index] = updated;
      });
      return updated;
    },
    async removeRule(id) {
      let found = false;
      await mutate(state => {
        const before = (state.rules ?? []).length;
        state.rules = (state.rules ?? []).filter(rule => rule.id !== id);
        found = state.rules.length !== before;
      });
      return found;
    },
    async addGrant(input) {
      const grant = {
        id: randomUUID(),
        fingerprint: normalizeText(input?.fingerprint).slice(0, 2000),
        toolCallId: normalizeText(input?.toolCallId) || undefined,
        agentId: normalizeText(input?.agentId),
        surface: normalizeText(input?.surface),
        note: normalizeText(input?.note).slice(0, 200) || undefined,
        scope: normalizeText(input?.scope) || 'once',
        createdAtMs: now(),
        expiresAtMs: Number(input?.expiresAtMs) > 0 ? Number(input.expiresAtMs) : now() + GRANT_TTL_MS,
      };
      await mutate(state => {
        if (!Array.isArray(state.grants)) state.grants = [];
        state.grants = state.grants.filter(item => item.expiresAtMs > now());
        state.grants.push(grant);
        if (state.grants.length > MAX_GRANTS) state.grants = state.grants.slice(-MAX_GRANTS);
      });
      return grant;
    },
    async removeGrant(id) {
      let found = false;
      await mutate(state => {
        const before = (state.grants ?? []).length;
        state.grants = (state.grants ?? []).filter(grant => grant.id !== id);
        found = state.grants.length !== before;
      });
      return found;
    },
    async listGrants() { return publicState().grants; },
    async pruneGrants() { return prune(); },
    /** A live grant of the same exact action by the same Bot on the same surface. */
    async findGrant(action) {
      const agentId = normalizeText(action?.agentId);
      const surface = normalizeText(action?.surface);
      const fingerprint = actionFingerprint(action);
      const at = now();
      return ((current() ?? initial).grants ?? []).find(grant => grant.agentId === agentId && grant.surface === surface
        && grant.fingerprint === fingerprint && grant.expiresAtMs > at) ?? null;
    },
    appendAudit,
    /** The operator's answer for one card: { rules, mode } and the high-impact floor. */
    decide(action) {
      const state = publicState();
      const floor = highImpactReason(action);
      if (floor) {
        return { action: 'refuse', reason: floor, mode: state.mode, ruleId: null };
      }
      const matched = matchAutoApprove(state, action);
      if (!matched) return { action: 'hold', mode: state.mode, ruleId: null };
      const ruleId = matched.rule.id;
      if (state.mode === 'apply') return { action: 'approve', ruleId, mode: 'apply', note: matched.rule.note };
      if (state.mode === 'log') return { action: 'log', ruleId, mode: 'log', note: matched.rule.note };
      return { action: 'hold', mode: state.mode, ruleId: null, matchedRuleId: ruleId };
    },
    audit: auditRecord,
  };
}

