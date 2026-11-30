import { t, html } from './i18n.js';
import { $, node, item, badge, button, confirmAction, dialog, copyText } from './ui.js';
import { icon } from './icons.js';

export function createUsersPage({ api, toast, busy, refresh }) {
  const panel = $('[data-panel=users]');
  panel.innerHTML = html(`<section id="users-section" class="section" hidden>
      <div class="section-head">
        <h2 class="section-title">用户与权限</h2>
        <div class="section-actions"><button id="user-add-btn" class="btn btn-primary btn-sm" type="button">添加用户</button></div>
      </div>
      <p class="hint">管理员可管理所有后台配置与用户；普通用户拥有独立的 Bot 与记忆空间，跟随上级后台配置且不能登录本后台，请在这里为其生成配对码，或让其用账号密码登录网页版。</p>
      <div id="user-list" class="card"></div>
    </section>
    <section id="user-pairing-panel" class="section" hidden>
      <div class="section-head"><h2 class="section-title">用户专属配对码</h2></div>
      <div class="card">
        <div class="row">
          <span class="row-copy"><span id="user-pairing-value" class="pairing-value" data-private></span><span id="user-pairing-meta" class="row-hint"></span></span>
          <button id="user-pairing-copy" class="btn" type="button">复制</button>
        </div>
      </div>
    </section>
    <dialog id="user-create-dialog" class="dialog"><form id="user-create-form">
      <div class="dialog-head"><h2>添加用户</h2><button type="button" data-close class="icon-btn" aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <label class="field">用户名<input name="username" required minlength="2" maxlength="32" pattern="[A-Za-z0-9._-]{2,32}" autocomplete="off" placeholder="例如 alice" data-private /></label>
        <label class="field">显示名称<input name="displayName" maxlength="80" autocomplete="off" placeholder="例如 Alice" data-private /></label>
        <label class="field">登录密码<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 个字符" /></label>
        <label class="field">角色权限<select name="role"><option value="member">普通用户（跟随上级配置）</option><option value="admin">管理员</option></select></label>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">创建用户</button></div>
    </form></dialog>
    <dialog id="user-password-dialog" class="dialog"><form id="user-password-form">
      <div class="dialog-head"><h2 id="user-password-title">重置密码</h2><button type="button" data-close class="icon-btn" aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <label class="field">新密码<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 个字符" /></label>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存</button></div>
    </form></dialog>`);

  const section = $('#users-section'), list = $('#user-list');
  const createDialog = dialog($('#user-create-dialog')), createForm = $('#user-create-form');
  const passwordDialog = dialog($('#user-password-dialog')), passwordForm = $('#user-password-form');
  let users = [], currentUser = null, loaded = false, editingUser = null;

  $('#user-add-btn').onclick = () => {
    createForm.reset();
    createDialog.showModal();
  };

  $('#user-pairing-copy').onclick = () => {
    const code = $('#user-pairing-value').textContent;
    if (code) copyText(code).then(() => toast(t('已复制'))).catch(() => toast(t('浏览器未允许复制，请选择文字后复制'), true));
  };

  createForm.onsubmit = event => {
    event.preventDefault();
    busy($('[type=submit]', createDialog), async () => {
      try {
        await api('/admin/api/users', {
          method: 'POST',
          body: {
            username: createForm.elements.username.value.trim(),
            displayName: createForm.elements.displayName.value.trim(),
            password: createForm.elements.password.value,
            role: createForm.elements.role.value,
          },
        });
        createDialog.close();
        toast(t('用户已创建'));
        await load();
      } catch (error) { toast(error.message, true); }
    });
  };

  passwordForm.onsubmit = event => {
    event.preventDefault();
    if (!editingUser) return;
    busy($('[type=submit]', passwordDialog), async () => {
      try {
        await api(`/admin/api/users/${editingUser.id}`, {
          method: 'PATCH',
          body: { password: passwordForm.elements.password.value },
        });
        passwordDialog.close();
        toast(t('密码已更新'));
      } catch (error) { toast(error.message, true); }
    });
  };

  function render() {
    const isAdmin = currentUser?.role === 'admin';
    section.hidden = !isAdmin;
    if (!isAdmin) {
      $('#user-pairing-panel').hidden = true;
      return;
    }
    const rows = users.map(user => {
      const badges = [
        badge(user.role === 'admin' ? t('管理员') : t('普通用户'), user.role === 'admin' ? 'accent' : ''),
      ];
      if (user.isPrimary) badges.push(badge(t('主账号')));
      if (user.disabled) badges.push(badge(t('已禁用'), 'warn'));

      const actions = [];
      if (!user.disabled) {
        const pairBtn = button(t('生成配对码'), { size: 'sm' });
        pairBtn.onclick = () => busy(pairBtn, async () => {
          try {
            const res = await api('/admin/api/pairing-keys', { method: 'POST', body: { userId: user.id } });
            $('#user-pairing-value').textContent = res.pairingKey;
            $('#user-pairing-meta').textContent = t('已为“{0}”生成配对码，5 分钟内有效', user.username);
            $('#user-pairing-panel').hidden = false;
            toast(t('配对码已生成'));
          } catch (error) { toast(error.message, true); }
        });
        actions.push(pairBtn);
      }

      const pwdBtn = button(t('改密'), { size: 'sm' });
      pwdBtn.onclick = () => {
        editingUser = user;
        passwordForm.reset();
        $('#user-password-title').textContent = t('重置“{0}”密码', user.username);
        passwordDialog.showModal();
      };
      actions.push(pwdBtn);

      // The server refuses a role change or a disable of the signed-in account, like a delete.
      if (!user.isPrimary && user.id !== currentUser?.id) {
        const nextRole = user.role === 'admin' ? 'member' : 'admin';
        const roleBtn = button(nextRole === 'admin' ? t('设为管理员') : t('设为普通用户'), { size: 'sm' });
        roleBtn.onclick = () => busy(roleBtn, async () => {
          try {
            await api(`/admin/api/users/${user.id}`, { method: 'PATCH', body: { role: nextRole } });
            await load();
            await refresh();
          } catch (error) { toast(error.message, true); }
        });
        actions.push(roleBtn);

        const toggleBtn = button(user.disabled ? t('启用') : t('禁用'), { size: 'sm' });
        toggleBtn.onclick = () => busy(toggleBtn, async () => {
          try {
            await api(`/admin/api/users/${user.id}`, { method: 'PATCH', body: { disabled: !user.disabled } });
            await load();
          } catch (error) { toast(error.message, true); }
        });
        actions.push(toggleBtn);

        if (user.id !== currentUser?.id) {
          const delBtn = button(t('删除'), { size: 'sm', variant: 'danger' });
          delBtn.onclick = async () => {
            if (!(await confirmAction({ title: t('删除用户“{0}”？', user.username), message: t('该用户的会话与设备将被立即撤销。'), action: t('删除') }))) return;
            busy(delBtn, async () => {
              try {
                await api(`/admin/api/users/${user.id}`, { method: 'DELETE' });
                toast(t('用户已删除'));
                await load();
              } catch (error) { toast(error.message, true); }
            });
          };
          actions.push(delBtn);
        }
      }

      return item({
        icon: 'shield',
        title: `${user.displayName || user.username} (@${user.username})`,
        badges,
        meta: [user.createdAt ? t('创建于 {0}', new Date(user.createdAt).toLocaleDateString()) : ''],
        actions,
      });
    });
    list.replaceChildren(...rows);
  }

  async function load() {
    if (currentUser?.role !== 'admin') {
      section.hidden = true;
      return;
    }
    try {
      const res = await api('/admin/api/users');
      users = res.users ?? [];
      loaded = true;
      render();
    } catch (error) {
      toast(error.message, true);
    }
  }

  return {
    load,
    status(state) {
      currentUser = state?.user ?? null;
      if (currentUser?.role === 'admin') {
        section.hidden = false;
        if (!loaded) load();
      } else {
        section.hidden = true;
        $('#user-pairing-panel').hidden = true;
      }
    },
    reset() {
      users = [];
      currentUser = null;
      loaded = false;
      section.hidden = true;
      $('#user-pairing-panel').hidden = true;
    },
  };
}
