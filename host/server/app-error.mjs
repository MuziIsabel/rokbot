// Copy for the Android companion ("error" / "unavailable" and the 1.27 avatar page's "Couldn't
// generate an avatar. Try again."). The phone names its language first; the Host's default is Chinese.
const messages = {
  zh: {
    'method-not-supported': '不支持的操作。',
    'not-found': '接口不存在。',
    unauthorized: '设备凭证无效，请重新配对。',
    forbidden: '当前设备无权执行此操作。',
    'invalid-request': '请求格式不正确。',
    'too-large': '请求内容过大。',
    'too-many-requests': '请求过于频繁，请稍后再试。',
    conflict: '操作与最新状态冲突，请刷新后再试。',
    busy: '服务正忙，请稍后再试。',
    unavailable: 'Host 暂时不可用，请稍后再试。',
    failed: 'Host 处理失败，请稍后再试。',
    'avatar-invalid': '头像描述无效，请重新填写。',
    'avatar-not-configured': '未配置图像生成服务：请在 Host 管理页的「媒体服务」中设置默认图像模型。',
    'avatar-provider': '图像生成服务出错，请稍后再试。',
    'avatar-timeout': '生成头像超时，请稍后再试。',
    'avatar-busy': '图像生成服务正忙，请稍后再试。',
    'avatar-cancelled': '生成已取消。',
    'profile-type': '头像需要 PNG、JPEG 或 WebP 的图片数据，或留空清除头像。',
    'profile-too-large': '头像最大为 2 MiB。',
    'profile-invalid': '资料格式不正确。',
    'member-console-closed': '普通用户不能登录 Host 后台，请使用客户端登录。',
  },
  en: {
    'method-not-supported': 'This operation is not supported.',
    'not-found': 'Not found.',
    unauthorized: 'The device credential is invalid; pair again.',
    forbidden: 'This device may not do that.',
    'invalid-request': 'The request is malformed.',
    'too-large': 'The request is too large.',
    'too-many-requests': 'Too many requests; try again in a moment.',
    conflict: 'This conflicts with the latest state; refresh and retry.',
    busy: 'The service is busy; try again in a moment.',
    unavailable: 'The Host is temporarily unavailable; try again in a moment.',
    failed: 'The Host could not complete the request; try again in a moment.',
    'avatar-invalid': 'Describe the avatar first.',
    'avatar-not-configured': 'Image generation is not configured. Set a default image model under Media services in the Host admin.',
    'avatar-provider': 'The image service failed; try again in a moment.',
    'avatar-timeout': 'Avatar generation timed out; try again in a moment.',
    'avatar-busy': 'The image service is busy; try again in a moment.',
    'avatar-cancelled': 'Avatar generation was cancelled.',
    'profile-type': 'The avatar must be PNG, JPEG or WebP image data, or empty to clear it.',
    'profile-too-large': 'Avatars are limited to 2 MiB.',
    'profile-invalid': 'The profile is malformed.',
    'member-console-closed': 'Member accounts cannot sign in to the Host console; use the client app instead.',
  },
};

export const APP_ERROR_CODES = new Set(Object.keys(messages.en));

/** `zh` unless the client names another language first (the Host's own default). */
export function requestLanguage(header) {
  const first = String(header ?? '').split(',')[0].split(';')[0].trim().toLowerCase();
  return !first || first === '*' || first.startsWith('zh') ? 'zh' : 'en';
}

export function appErrorMessage(code, header) {
  const text = messages[requestLanguage(header)];
  return text[code] ?? text.failed;
}

const DEFAULT_CODE = { 400: 'invalid-request', 401: 'unauthorized', 403: 'forbidden', 404: 'not-found', 405: 'method-not-supported',
  409: 'conflict', 413: 'too-large', 415: 'invalid-request', 429: 'too-many-requests' };

/**
 * The legacy `{ error }` object the cloud API returns and every app's networking layer turns into
 * its generic failure text; `x-rokbot-error` carries the Host's own reason (and the app's copy).
 * Paths that already answer in an RPC shape keep their body untouched.
 */
export function sendAppError(request, response, error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  const code = APP_ERROR_CODES.has(error?.appCode) ? error.appCode : (DEFAULT_CODE[status] ?? 'failed');
  const language = requestLanguage(request.headers?.['accept-language']);
  const message = String(error?.message || appErrorMessage(code, request.headers?.['accept-language'])).slice(0, 500);
  const payload = Buffer.from(JSON.stringify({ error: { error: message, code } }));
  // Headers go through writeHead: sendJson settles the response itself.
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length,
    'cache-control': 'no-store', 'x-rokbot-error': code, 'x-rokbot-error-language': language });
  return response.end(payload);
}
