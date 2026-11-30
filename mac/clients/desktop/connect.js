import { rokText as text } from './i18n.mjs';
import { normalizePairingCode } from './pairing-code.mjs';
const server = document.querySelector('#server');
const tailcat = document.querySelector('#tailcat');
const key = document.querySelector('#key');
const username = document.querySelector('#username');
const password = document.querySelector('#password');
const keyGroup = document.querySelector('#key-group');
const passwordGroup = document.querySelector('#password-group');
const modeCode = document.querySelector('#mode-code');
const modePassword = document.querySelector('#mode-password');
const status = document.querySelector('#status');
const connect = document.querySelector('#connect');
const disconnect = document.querySelector('#disconnect');
let saved = null;
let authMode = 'password';
const canRetry = () => Boolean(saved && server.value === saved.server && tailcat.checked === (saved.preferTailcat ?? saved.tailcat === true));
document.documentElement.lang = /^zh/i.test(window.connection.locale) ? 'zh-CN' : 'en';
document.title = text('连接 RokBot', 'Connect RokBot');
document.querySelector('h1').textContent = text('连接你的 RokBot', 'Connect your RokBot');
document.querySelector('[for=server]').textContent = text('Host 公网地址', 'Host address');
const tailcatLabel = document.querySelector('#tailcat-label');
if (tailcatLabel) tailcatLabel.textContent = text('尝试 Tailcat 直连（失败自动回退公网地址）', 'Try Tailcat direct (auto-fallback to public URL)');
tailcat.checked = true;
server.type = 'text';
server.placeholder = 'https://bot.example.com';
document.querySelector('[for=key]').textContent = text('配对码', 'Pairing code');
document.querySelector('[for=username]').textContent = text('用户名', 'Username');
document.querySelector('[for=password]').textContent = text('密码', 'Password');
modeCode.textContent = text('配对码', 'Pairing code');
modePassword.textContent = text('账号密码', 'Account');
key.placeholder = text('配对码', 'Pairing code');
username.placeholder = text('用户名（默认管理员可留空）', 'Username (optional for admin)');
password.placeholder = text('密码', 'Password');
connect.textContent = text('连接', 'Connect');
const updateRetry = () => {
  const retry = canRetry();
  key.required = authMode === 'code' && !retry;
  password.required = authMode === 'password' && !retry;
  key.placeholder = authMode === 'code' && retry ? text('可留空以重新连接', 'Leave blank to reconnect') : text('配对码', 'Pairing code');
  password.placeholder = authMode === 'password' && retry ? text('可留空以重新连接', 'Leave blank to reconnect') : text('密码', 'Password');
  if (saved) {
    const emptyCred = authMode === 'password' ? (!password.value && !username.value) : !key.value;
    connect.textContent = retry && emptyCred ? text('重新连接', 'Reconnect') : text('重新配对', 'Pair again');
  }
};
const setAuthMode = nextMode => {
  authMode = nextMode === 'code' ? 'code' : 'password';
  const isPassword = authMode === 'password';
  keyGroup.hidden = isPassword;
  passwordGroup.hidden = !isPassword;
  key.disabled = isPassword;
  username.disabled = !isPassword;
  password.disabled = !isPassword;
  modeCode.classList?.toggle('active', !isPassword);
  modePassword.classList?.toggle('active', isPassword);
  modeCode.setAttribute?.('aria-pressed', String(!isPassword));
  modePassword.setAttribute?.('aria-pressed', String(isPassword));
  updateRetry();
};
setAuthMode('password');
modeCode.addEventListener('click', () => { if (!connect.disabled) { setAuthMode('code'); key.focus?.(); } });
modePassword.addEventListener('click', () => { if (!connect.disabled) { setAuthMode('password'); username.focus?.(); } });
tailcat.onchange = () => {
  server.type = 'text';
  server.placeholder = 'https://bot.example.com';
  updateRetry();
};
server.addEventListener('input', updateRetry);
username.addEventListener('input', updateRetry);
password.addEventListener('input', updateRetry);
const tidyKey = () => { key.value = normalizePairingCode(key.value); updateRetry(); };
key.addEventListener('input', event => { if (!event.isComposing) tidyKey(); });
key.addEventListener('compositionend', tidyKey);
disconnect.textContent = text('退出连接', 'Disconnect');
window.connection.status().then(result => {
  saved = result.paired && !result.connected ? result : null;
  server.value = result.publicServer || result.server || '';
  tailcat.checked = result.preferTailcat !== undefined ? result.preferTailcat === true : (result.paired ? result.tailcat === true : true);
  tailcat.onchange();
  disconnect.hidden = !result.paired;
  if (result.error) status.textContent = result.error;
  if (result.connected) connect.textContent = text('重新配对', 'Pair again');
}).catch(error => { status.textContent = error.message; });
document.querySelector('#form').addEventListener('submit', async event => {
  event.preventDefault();
  if (connect.disabled) return;
  connect.disabled = true; disconnect.disabled = true; modeCode.disabled = true; modePassword.disabled = true;
  status.textContent = text('正在连接…', 'Connecting…'); status.style.color = '#aaa';
  try {
    const trimmedUsername = username.value.trim();
    const isPasswordRetry = authMode === 'password' && canRetry() && !password.value && !trimmedUsername;
    const result = authMode === 'password'
      ? await window.connection.pair(server.value, password.value, tailcat.checked, isPasswordRetry, 'password', trimmedUsername)
      : await window.connection.pair(server.value, key.value, tailcat.checked, canRetry() && !key.value, 'code');
    if (!result.ok) throw new Error(result.error || text('连接失败，请检查地址和凭证后重试。', 'Could not connect. Check the address and credentials, then try again.'));
    key.value = ''; password.value = ''; status.textContent = text('已连接', 'Connected');
  } catch (error) { status.textContent = error?.message || text('连接失败，请重试。', 'Could not connect. Try again.'); status.style.color = '#f09b94'; }
  finally { connect.disabled = false; disconnect.disabled = false; modeCode.disabled = false; modePassword.disabled = false; }
});
disconnect.addEventListener('click', async () => {
  if (disconnect.disabled) return;
  connect.disabled = true; disconnect.disabled = true; modeCode.disabled = true; modePassword.disabled = true;
  try {
    await window.connection.disconnect(); key.value = ''; username.value = ''; password.value = ''; disconnect.hidden = true; saved = null; updateRetry();
    connect.textContent = text('连接', 'Connect'); status.textContent = text('已断开', 'Disconnected');
  } catch (error) { status.textContent = error?.message || text('连接失败，请重试。', 'Could not connect. Try again.'); status.style.color = '#f09b94'; }
  finally { connect.disabled = false; disconnect.disabled = false; modeCode.disabled = false; modePassword.disabled = false; }
});

const savedAccountsBox = document.querySelector('#saved-accounts');
const savedAccountsTitle = document.querySelector('#saved-accounts-title');
const savedAccountsList = document.querySelector('#saved-accounts-list');
if (savedAccountsTitle) savedAccountsTitle.textContent = text('已保存的账号（点击切换）', 'Saved accounts');

async function loadSavedAccounts() {
  if (typeof window.connection?.listAccounts !== 'function' || !savedAccountsBox || !savedAccountsList || typeof document.createElement !== 'function') return;
  try {
    const res = await window.connection.listAccounts();
    const accounts = Array.isArray(res?.accounts) ? res.accounts : [];
    savedAccountsBox.hidden = accounts.length === 0;
    if (typeof savedAccountsList.replaceChildren !== 'function') return;
    const rows = accounts.map(acc => {
      const row = document.createElement('div');
      row.className = 'saved-account-row';
      const meta = document.createElement('div');
      meta.className = 'saved-account-meta';
      const title = document.createElement('strong');
      const label = acc.user?.displayName || acc.user?.username || acc.deviceId;
      title.textContent = acc.active ? `${label} · ${text('当前', 'Active')}` : label;
      const sub = document.createElement('span');
      sub.textContent = acc.server || (acc.tailcat ? 'Tailcat' : '');
      meta.append(title, sub);
      const actions = document.createElement('div');
      actions.className = 'saved-account-actions';
      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.textContent = text('切换', 'Switch');
      switchBtn.disabled = acc.active;
      switchBtn.onclick = async () => {
        status.textContent = text('正在切换账号…', 'Switching account…'); status.style.color = '#aaa';
        const switched = await window.connection.switchAccount(acc.id);
        if (!switched?.ok) { status.textContent = switched?.error || text('切换失败', 'Switch failed'); status.style.color = '#f09b94'; }
        else { status.textContent = text('已切换', 'Switched'); void loadSavedAccounts(); }
      };
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.textContent = text('移除', 'Remove');
      removeBtn.onclick = async () => {
        await window.connection.removeAccount(acc.id);
        void loadSavedAccounts();
      };
      actions.append(switchBtn, removeBtn);
      row.append(meta, actions);
      return row;
    });
    savedAccountsList.replaceChildren(...rows);
  } catch {}
}
void loadSavedAccounts();
