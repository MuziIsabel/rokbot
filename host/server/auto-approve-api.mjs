// Admin API for the Host's auto-approve rules (#85, phase 1): the operator reads and writes the
// rules, switches the mode, sees and revokes the "always allow" grants, and reads the audit.
// Only an owner session that offers the console's CSRF header reaches these routes; the Host
// itself (host/runtime/auto-approve-rules.mjs) never accepts a rule from a chat message.
//
//   GET    /admin/api/auto-approve                 { mode, rules, grants, auditFile }
//   PUT    /admin/api/auto-approve                 { mode }  (off | log | apply)
//   POST   /admin/api/auto-approve/rules           { note, enabled, surfaces, decisions, toolKinds,
//                                                    targetPatterns, blockedEffects, platforms }
//   PATCH  /admin/api/auto-approve/rules/:id       the same fields, only what changes
//   DELETE /admin/api/auto-approve/rules/:id
//   GET    /admin/api/auto-approve/grants          { grants }
//   DELETE /admin/api/auto-approve/grants/:id
//   GET    /admin/api/auto-approve/audit?limit=    { records }  newest first
import { NOT_FOUND } from '../runtime/auto-approve-rules.mjs';
import { check, jsonBody, sendJson } from './security.mjs';

const PREFIX = '/admin/api/auto-approve';

const badRequest = error => {
  if (error instanceof TypeError || error instanceof RangeError) return Object.assign(new Error(error.message), { status: 400 });
  return error;
};

export async function autoApproveAdmin(request, response, path, store) {
  const method = request.method;
  if (method === 'GET' && path === PREFIX) {
    await store.loadForAdmin();
    const state = store.state();
    return sendJson(response, 200, { mode: state.mode, rules: state.rules, grants: await store.listGrants(),
      auditFile: store.auditFile, digest: await store.adminDigest() });
  }
  if (method === 'PUT' && path === PREFIX) {
    const body = await jsonBody(request, 8 * 1024);
    let state;
    try { state = await store.setModeFromAdmin(String(body?.mode ?? '')); }
    catch (error) { throw badRequest(error); }
    return sendJson(response, 200, { mode: state.mode });
  }
  if (path === `${PREFIX}/rules`) {
    if (method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    const body = await jsonBody(request, 32 * 1024);
    let rule;
    try { rule = await store.addRuleFromAdmin(body); }
    catch (error) { throw badRequest(error); }
    return sendJson(response, 200, { rule });
  }
  const ruleMatch = path.match(new RegExp(`^${PREFIX}/rules/([A-Za-z0-9-]{1,64})$`));
  if (ruleMatch) {
    const id = ruleMatch[1];
    if (method === 'PATCH') {
      const body = await jsonBody(request, 32 * 1024);
      let rule;
      try { rule = await store.updateRuleFromAdmin(id, body); }
      catch (error) { throw badRequest(error); }
      check(rule !== NOT_FOUND, 404, '规则不存在');
      return sendJson(response, 200, { rule });
    }
    if (method === 'DELETE') {
      const removed = await store.removeRuleFromAdmin(id);
      check(removed, 404, '规则不存在');
      return sendJson(response, 200, { ok: true });
    }
    return sendJson(response, 405, { error: 'Method not allowed' });
  }
  if (path === `${PREFIX}/grants`) {
    if (method !== 'GET') return sendJson(response, 405, { error: 'Method not allowed' });
    return sendJson(response, 200, { grants: await store.listGrantsFromAdmin() });
  }
  const grantMatch = path.match(new RegExp(`^${PREFIX}/grants/([A-Za-z0-9-]{1,64})$`));
  if (grantMatch) {
    if (method !== 'DELETE') return sendJson(response, 405, { error: 'Method not allowed' });
    const removed = await store.removeGrantFromAdmin(grantMatch[1]);
    check(removed, 404, '授权不存在');
    return sendJson(response, 200, { ok: true });
  }
  if (path === `${PREFIX}/audit`) {
    if (method !== 'GET') return sendJson(response, 405, { error: 'Method not allowed' });
    const limit = Number(new URL(request.url ?? PREFIX, 'http://localhost').searchParams.get('limit') ?? 100);
    return sendJson(response, 200, { records: await store.recentAudit(Number.isFinite(limit) ? limit : 100) });
  }
  return sendJson(response, 404, { error: 'Not found' });
}
