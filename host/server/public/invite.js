import { t, localize } from './i18n.js';
import { $ } from './ui.js';

localize(document.body);

const lead = $('#invite-lead');
const errBox = $('#invite-error');
const form = $('#invite-form');
const done = $('#invite-done');
const doneText = $('#invite-done-text');
const webLoginLink = $('#invite-web-login');

const showError = (msg) => {
  errBox.textContent = msg;
  errBox.hidden = !msg;
};

const match = /^\/invite\/([A-Za-z0-9_-]{32,256})\/?$/.exec(location.pathname);
const token = match ? match[1] : '';

async function request(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(typeof data?.error === 'string' ? t(data.error) : t('请求失败 ({0})', res.status));
  return data;
}

async function init() {
  if (!token) {
    lead.hidden = true;
    showError(t('邀请链接无效。'));
    return;
  }
  try {
    const info = await request(`/api/public/invites/${encodeURIComponent(token)}`);
    const roleLabel = info.role === 'admin' ? t('管理员') : t('普通用户');
    const hostName = info.hostName || 'RokBot Host';
    $('#invite-title').textContent = t('加入 {0}', hostName);
    lead.textContent = info.note
      ? t('你受邀以「{0}」身份加入 {1}（{2}）。请设置你的账号和密码。', roleLabel, hostName, info.note)
      : t('你受邀以「{0}」身份加入 {1}。请设置你的账号和密码。', roleLabel, hostName);
    if (info.webLoginUrl) webLoginLink.href = info.webLoginUrl;
    form.hidden = false;
    $('#invite-username').focus();
  } catch (error) {
    lead.hidden = true;
    showError(error.message);
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('');
  const username = $('#invite-username').value.trim();
  const displayName = $('#invite-display-name').value.trim();
  const password = $('#invite-password').value;
  const confirmPassword = $('#invite-confirm').value;
  if (password !== confirmPassword) {
    showError(t('两次输入的密码不一致。'));
    return;
  }
  const submitBtn = $('#invite-submit');
  submitBtn.disabled = true;
  try {
    const result = await request(`/api/public/invites/${encodeURIComponent(token)}/accept`, {
      username,
      displayName,
      password,
    });
    form.hidden = true;
    lead.hidden = true;
    if (result.webLoginUrl) webLoginLink.href = result.webLoginUrl;
    doneText.textContent = t('账号“@{0}”创建成功！现在可以用用户名和密码在桌面端、移动端或网页版登录。', result.user.username);
    done.hidden = false;
  } catch (error) {
    showError(error.message);
    submitBtn.disabled = false;
  }
});

void init();
