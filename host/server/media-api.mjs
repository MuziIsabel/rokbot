import { check, jsonBody, sendJson } from './security.mjs';

const adminOnlyMessage = '仅管理员可执行此操作，普通用户跟随上级配置';

/** Invoke only after the shared console session and mutation-origin checks. */
export async function mediaAdmin(request, response, path, { mediaSettings, webSettings, webServices, isAdmin = true }) {
  const method = request.method;
  const sendInherited = (value) => {
    if (!isAdmin) response.setHeader('x-rokbot-inherited-readonly', '1');
    const body = !isAdmin && value && typeof value === 'object' && !Array.isArray(value)
      ? { ...value, readOnly: true, inheritedFrom: 'host-admin' }
      : value;
    sendJson(response, 200, body);
  };
  if (path === '/admin/api/media') {
    if (method === 'GET') { sendInherited(mediaSettings.publicConfig()); return true; }
    if (method === 'PUT') { check(isAdmin, 403, adminOnlyMessage); sendJson(response, 200, await mediaSettings.save(await jsonBody(request, 4 * 1024 * 1024))); return true; }
  }
  const catalog = /^\/admin\/api\/media\/catalog\/([A-Za-z0-9_.-]+)$/.exec(path);
  if (catalog && method === 'GET') {
    check(isAdmin, 403, adminOnlyMessage);
    sendJson(response, 200, await mediaSettings.catalog(catalog[1])); return true;
  }
  if (path === '/admin/api/web-services') {
    if (method === 'GET') { sendInherited(webSettings.publicConfig()); return true; }
    if (method === 'PUT') { check(isAdmin, 403, adminOnlyMessage); sendJson(response, 200, await webSettings.save(await jsonBody(request))); return true; }
  }
  if (path === '/admin/api/web-services/test' && method === 'POST') {
    check(isAdmin, 403, adminOnlyMessage);
    const body = await jsonBody(request);
    const kind = body.kind === 'fetch' ? 'fetch' : 'search';
    const result = await webServices.invoke(kind, body.value, { modelId: body.model });
    sendJson(response, 200, kind === 'fetch' ? { ok: true, characters: result.content.length }
      : { ok: true, sources: result.documents.length }); return true;
  }
  return false;
}
