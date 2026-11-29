import { HttpError, check, jsonBody, sendJson } from './security.mjs';
import { validateAvatar } from './avatar.mjs';
import { appErrorMessage, requestLanguage } from './app-error.mjs';

// The account profile every app draws its own round avatar from (sidebar, settings, chat title).
//
// Official 1.27.0 sources (Hermes: setGrokBotUserProfileSelfie / getGrokBotUserProfile /
// userProfileOf, and the avatar page's Done button):
//   GET/POST  aiserver.v1.GrokBotService/GetGrokBotUserProfile
//             -> { profile: { displayName, selfie: { imageUrl, version } | null, selfieFirstSavedAtMs } }
//   POST      aiserver.v1.GrokBotService/SetGrokBotUserProfilePhoto
//             <= { kind: GROK_BOT_USER_PROFILE_PHOTO_KIND_SELFIE, imageDataUrl: data URL | '' }
//             -> { profile: ... }
// Nothing answered GetGrokBotUserProfile, so userProfileOf threw and the avatar page's selfie state
// stayed "unreadable". Its Done handler still called SetGrokBotUserProfilePhoto, which fell through
// to a 404 "页面不存在", and the panel then closed without saving or saying anything.
//
// The same avatar is the Host profile's (GET/PUT /local/profile -> user-profile.json avatarDataUrl,
// validated by validateAvatar), which the desktop, Web, iOS and native Android screens show. Both
// RPCs read and write that one record, so the app's avatar page is the same edit as the web profile.

export const PROFILE_RPC_PATH = '/aiserver.v1.GrokBotService/GetGrokBotUserProfile';
export const PROFILE_PHOTO_RPC_PATH = '/aiserver.v1.GrokBotService/SetGrokBotUserProfilePhoto';
export const PROFILE_RPC_PATHS = [PROFILE_RPC_PATH, PROFILE_PHOTO_RPC_PATH];
export const USER_PROFILE_PHOTO_KIND = 'GROK_BOT_USER_PROFILE_PHOTO_KIND_SELFIE';
const MAX_PHOTO_BODY = 3 * 1024 * 1024;

const positive = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

/**
 * Maps the Host profile (user-profile.json) to the client's UserProfile shape. `selfie.imageUrl` is
 * fetched by the RN image loader and sent to cloud APIs as the profile picture, so it only ever
 * points at the Host's own /local/profile/avatar.
 */
export function clientProfile(profile, { origin }) {
  const hasAvatar = typeof profile?.avatarDataUrl === 'string' && profile.avatarDataUrl.startsWith('data:');
  const version = Number.isInteger(profile?.avatarVersion) && profile.avatarVersion >= 0 ? profile.avatarVersion : null;
  const avatar = hasAvatar ? { imageUrl: `${origin}/local/profile/avatar`, version: String(version ?? 0) } : null;
  const first = hasAvatar ? positive(Date.parse(profile.updatedAt ?? '')) : null;
  return {
    displayName: typeof profile?.displayName === 'string' ? profile.displayName : '',
    ...(avatar ? { selfie: avatar } : {}),
    ...(first ? { selfieFirstSavedAtMs: first } : {}),
  };
}

export class UserProfilePhoto {
  constructor({ profile, origin = () => '' } = {}) {
    this.profile = profile;
    this.origin = origin;
  }

  async current(request, { userId = 'default' } = {}) {
    const profile = typeof this.profile.currentAsync === 'function'
      ? await this.profile.currentAsync(userId)
      : this.profile.current(userId);
    return clientProfile(profile, { origin: this.origin(request) });
  }

  /** Saves the selfie into the Host profile (an empty imageDataUrl clears it). */
  async save(input, request, { userId = 'default' } = {}) {
    const language = requestLanguage(request.headers?.['accept-language']);
    if (input?.kind !== USER_PROFILE_PHOTO_KIND)
      throw new HttpError(400, language === 'zh' ? '不支持的头像类型。' : 'Unsupported avatar kind.', { appCode: 'profile-invalid' });
    const value = input?.imageDataUrl;
    if (value !== undefined && value !== null && value !== '') {
      check(typeof value === 'string' && value.startsWith('data:image/'), 400, appErrorMessage('profile-type', language));
      // validateAvatar: data:image/(png|jpeg|webp);base64, header and CRC checks, <= 2 MiB. Its
      // message is the Host's default Chinese; the phone asked, so answer in its language.
      try {
        validateAvatar(value);
      } catch (error) {
        if (!error?.status) throw error;
        const code = error.status === 413 ? 'profile-too-large' : 'profile-type';
        throw Object.assign(new Error(appErrorMessage(code, language)), { status: error.status, appCode: code });
      }
    }
    const avatarDataUrl = value === '' ? null : value;
    const current = typeof this.profile.currentAsync === 'function'
      ? await this.profile.currentAsync(userId)
      : this.profile.current(userId);
    const saved = avatarDataUrl === (current.avatarDataUrl ?? null)
      ? current
      // The version moves with every change so the client's image cache key moves too.
      : await this.profile.save({
        displayName: typeof current.displayName === 'string' && current.displayName.trim() ? current.displayName : '本地工作区',
        avatarDataUrl,
      }, { userId, extra: { avatarVersion: (Number.isInteger(current.avatarVersion) && current.avatarVersion >= 0 ? current.avatarVersion : 0) + 1 } });
    return { profile: clientProfile(saved, { origin: this.origin(request) }) };
  }

  /** The two RPC paths; both reply in the RPC JSON shape (HTTP 200). */
  async route(request, response, { userId = request.rokbotUserId ?? 'default' } = {}) {
    const path = request.url.split('?')[0];
    if (path === PROFILE_RPC_PATH) {
      check(request.method === 'GET' || request.method === 'POST', 405, '不支持的请求方法');
      if (request.method === 'POST') await jsonBody(request, 64 * 1024, { allowEmpty: true }).catch(() => ({}));
      return sendJson(response, 200, { profile: await this.current(request, { userId }) });
    }
    check(request.method === 'POST', 405, '不支持的请求方法');
    const input = await jsonBody(request, MAX_PHOTO_BODY, { allowEmpty: true });
    return sendJson(response, 200, await this.save(input, request, { userId }));
  }

  /** GET /local/profile/avatar: the profile avatar bytes behind clientProfile's image URL. */
  async serveAvatar(response, { userId = 'default' } = {}) {
    const profile = typeof this.profile.currentAsync === 'function'
      ? await this.profile.currentAsync(userId)
      : this.profile.current(userId);
    const value = profile.avatarDataUrl;
    const match = typeof value === 'string' && /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(value);
    if (!match) {
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return response.end(JSON.stringify({ error: '还没有头像' }));
    }
    const bytes = Buffer.from(match[2], 'base64');
    response.writeHead(200, {
      'content-type': match[1],
      'content-length': bytes.length,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    return response.end(bytes);
  }
}

