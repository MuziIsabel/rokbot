import { check, jsonBody, sendJson, HttpError } from './security.mjs';
import { pluginAdmin } from './plugins-api.mjs';
import { webhookAdmin } from './webhooks-api.mjs';
import { sharingAdmin } from './sharing-api.mjs';
import { federationAdmin } from './federation-api.mjs';
import { mediaAdmin } from './media-api.mjs';
import { promptAdmin } from './prompt-api.mjs';

const adminOnlyMessage = '仅管理员可执行此操作，普通用户跟随上级配置';

function sendInherited(response, status, value, isAdmin) {
  if (!isAdmin) response.setHeader('x-rokbot-inherited-readonly', '1');
  const body = !isAdmin && value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value, readOnly: true, inheritedFrom: 'host-admin' }
    : value;
  return sendJson(response, status, body);
}

/** Called after the common console authentication and mutation-origin checks. */
export async function adminExtensions(request, response, path, { harness, skills, executionNode, plugins, webhooks, verifyAgent, sharing, federation, mediaSettings, webSettings, webServices, prompts, isAdmin = true, userId = 'default', canAccessAgent = null }) {
  const method = request.method;
  if (path.startsWith('/admin/api/plugins')) {
    check(isAdmin, 403, adminOnlyMessage);
    if (await pluginAdmin(request, response, path, plugins)) return true;
  }
  if (await webhookAdmin(request, response, path, webhooks, verifyAgent, { isAdmin, userId, canAccessAgent })) return true;
  if (path.startsWith('/admin/api/sharing')) {
    check(isAdmin, 403, adminOnlyMessage);
    if (await sharingAdmin(request, response, path, sharing)) return true;
  }
  if (path.startsWith('/admin/api/federation')) {
    check(isAdmin, 403, adminOnlyMessage);
    if (await federationAdmin(request, response, path, federation)) return true;
  }
  if (await mediaAdmin(request, response, path, { mediaSettings, webSettings, webServices, isAdmin })) return true;
  if (await promptAdmin(request, response, path, prompts, { isAdmin })) return true;
  if (path === '/admin/api/execution') {
    check(isAdmin, 403, adminOnlyMessage);
    if (method === 'GET') { sendJson(response, 200, executionNode.publicConfig()); return true; }
    if (method === 'PUT') { sendJson(response, 200, await executionNode.save(await jsonBody(request))); return true; }
  }
  if (path === '/admin/api/execution/test' && method === 'POST') {
    check(isAdmin, 403, adminOnlyMessage);
    sendJson(response, 200, await executionNode.test(await jsonBody(request))); return true;
  }
  if (path === '/admin/api/harness') {
    if (method === 'GET') { sendInherited(response, 200, harness.current(), isAdmin); return true; }
    if (method === 'PUT') { check(isAdmin, 403, adminOnlyMessage); sendJson(response, 200, await harness.save(await jsonBody(request))); return true; }
  }
  if (!path.startsWith('/admin/api/skills')) return false;
  const match = /^\/admin\/api\/skills(?:\/([a-z][a-z0-9-]{0,63}))?$/.exec(path);
  if (!match) throw new HttpError(404, 'Skill not found');
  const id = match[1];
  if (method !== 'GET') check(isAdmin, 403, adminOnlyMessage);
  let result;
  if (method === 'GET') result = id ? skills.get(id, new URL(request.url, 'http://local').searchParams.get('version') || undefined) : skills.list();
  else if (method === 'POST' && !id) result = await skills.publish(await jsonBody(request, 15 * 1024 * 1024));
  else if (method === 'PATCH' && id) result = await skills.update(id, await jsonBody(request));
  else if (method === 'DELETE' && id) result = await skills.remove(id);
  else throw new HttpError(405, 'Method not allowed');
  sendInherited(response, method === 'POST' ? 201 : 200, result, isAdmin); return true;
}
