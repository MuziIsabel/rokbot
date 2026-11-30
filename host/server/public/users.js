import { t, html } from './i18n.js';
import { $, node, item, badge, button, confirmAction, dialog, copyText } from './ui.js';
import { icon } from './icons.js';

export function createUsersPage({ api, toast, busy, refresh }) {
  const panel = $('[data-panel=users]');
  panel.innerHTML = html(`<section id="users-section" class="section" hidden>
      <div class="section-head">
        <h2 class="section-title">用户与权限</h2>
        <div class="section-actions"><button id="user-invite-btn" class="btn btn-sm" type="button">生成邀请链接</button><button id="user-add-btn" class="btn btn-primary btn-sm" type="button">添加用户</button></div>
      </div>
      <p class="hint">管理员可管理所有后台配置与用户；普通用户拥有独立的 Bot 与记忆空间，跟随上级后台配置且不能登录本后台，可使用邀请链接自助建号，或直接用账号密码在客户端与网页版登录。</p>
      <div id="user-list" class="card"></div>
    </section>
    <section id="user-invite-panel" class="section" hidden>
      <div class="section-head"><h2 class="section-title">邀请链接</h2></div>
      <div class="card">
        <div class="row">
          <span class="row-copy"><span id="user-invite-url" class="pairing-value" data-private></span><span id="user-invite-meta" class="row-hint"></span></span>
          <button id="user-invite-copy" class="btn" type="button">复制链接</button>
        </div>
      </div>
    </section>
    <section id="user-invites-section" class="section" hidden>
      <div class="section-head"><h2 class="section-title">有效邀请列表</h2></div>
      <div id="user-invite-list" class="card"></div>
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
        <label class="field">执行容器配额（按需拉起）<select name="boxPreset"><option value="standard">2核 4G（默认）</option><option value="high">4核 8G</option></select></label>
        <p class="hint">每用户独立容器与独立 Docker 网络，镜像跟随 Host 统一版本且空闲自动停止。</p>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">创建用户</button></div>
    </form></dialog>
    <dialog id="user-box-dialog" class="dialog"><form id="user-box-form">
      <div class="dialog-head"><h2 id="user-box-title">用户 Box 配置</h2><button type="button" data-close class="icon-btn" aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <p id="user-box-summary" class="hint"></p>
        <label class="field">统一镜像（由 Host 锁定）<input name="image" readonly /></label>
        <label class="field">CPU / 内存配额<select name="preset"><option value="standard">2核 4G（默认）</option><option value="high">4核 8G</option></select></label>
        <label class="field">空闲自动停止（分钟）<input name="idleStopMinutes" type="number" min="5" max="1440" value="30" required /></label>
        <label class="field"><input name="enabled" type="checkbox" checked /> 允许按需拉起独立 Box</label>
      </div>
      <div class="dialog-foot">
        <button id="user-box-stop-btn" type="button" class="btn" hidden>停止容器</button>
        <button type="button" class="btn" data-close>取消</button>
        <button type="submit" class="btn btn-primary">保存配额</button>
      </div>
    </form></dialog>
    <dialog id="user-invite-dialog" class="dialog"><form id="user-invite-form">
      <div class="dialog-head"><h2>生成邀请链接</h2><button type="button" data-close class="icon-btn" aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <label class="field">角色权限<select name="role"><option value="member">普通用户（跟随上级配置）</option><option value="admin">管理员</option></select></label>
        <label class="field">执行容器配额（按需拉起）<select name="boxPreset"><option value="standard">2核 4G（默认）</option><option value="high">4核 8G</option></select></label>
        <label class="field">有效期（小时）<input name="expiresHours" type="number" min="1" max="720" value="72" required /></label>
        <label class="field">备注（可选）<input name="note" maxlength="120" autocomplete="off" placeholder="例如 研发部新成员" /></label>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">生成链接</button></div>
    </form></dialog>
    <dialog id="user-password-dialog" class="dialog"><form id="user-password-form">
      <div class="dialog-head"><h2 id="user-password-title">重置密码</h2><button type="button" data-close class="icon-btn" aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <label class="field">新密码<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 个字符" /></label>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存</button></div>
    </form></dialog>`);

  const section = $('#users-section'), list = $('#user-list');
  const invitesSection = $('#user-invites-section'), inviteList = $('#user-invite-list');
  const createDialog = dialog($('#user-create-dialog')), createForm = $('#user-create-form');
  const inviteDialog = dialog($('#user-invite-dialog')), inviteForm = $('#user-invite-form');
  const boxDialog = dialog($('#user-box-dialog')), boxForm = $('#user-box-form'), boxStopBtn = $('#user-box-stop-btn');
  const passwordDialog = dialog($('#user-password-dialog')), passwordForm = $('#user-password-form');
  let users = [], invites = [], currentUser = null, loaded = false, editingUser = null, hostBoxImage = '';

  $('#user-add-btn').onclick = () => {
    createForm.reset();
    createDialog.showModal();
  };

  $('#user-invite-btn').onclick = () => {
    inviteForm.reset();
    inviteDialog.showModal();
  };

  $('#user-invite-copy').onclick = () => {
    const url = $('#user-invite-url').textContent;
    if (url) copyText(url).then(() => toast(t('邀请链接已复制'))).catch(() => toast(t('浏览器未允许复制，请选择文字后复制'), true));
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
            box: { preset: createForm.elements.boxPreset?.value || 'standard' },
          },
        });
        createDialog.close();
        toast(t('用户已创建'));
        await load();
      } catch (error) { toast(error.message, true); }
    });
  };

  inviteForm.onsubmit = event => {
    event.preventDefault();
    busy($('[type=submit]', inviteDialog), async () => {
      try {
        const res = await api('/admin/api/invites', {
          method: 'POST',
          body: {
            role: inviteForm.elements.role.value,
            boxPreset: inviteForm.elements.boxPreset.value,
            expiresHours: Number(inviteForm.elements.expiresHours.value),
            note: inviteForm.elements.note.value.trim(),
          },
        });
        inviteDialog.close();
        $('#user-invite-url').textContent = res.url;
        $('#user-invite-meta').textContent = t('单次有效，过期时间：{0}', new Date(res.invite.expiresAt).toLocaleString());
        $('#user-invite-panel').hidden = false;
        toast(t('邀请链接已生成'));
        await load();
      } catch (error) { toast(error.message, true); }
    });
  };

  boxForm.onsubmit = event => {
    event.preventDefault();
    if (!editingUser) return;
    busy($('[type=submit]', boxDialog), async () => {
      try {
        await api(`/admin/api/users/${editingUser.id}/box`, {
          method: 'PUT',
          body: {
            preset: boxForm.elements.preset.value,
            idleStopMinutes: Number(boxForm.elements.idleStopMinutes.value),
            enabled: boxForm.elements.enabled.checked,
          },
        });
        boxDialog.close();
        toast(t('Box 配额已更新'));
        await load();
      } catch (error) { toast(error.message, true); }
    });
  };

  boxStopBtn.onclick = () => {
    if (!editingUser) return;
    busy(boxStopBtn, async () => {
      try {
        await api(`/admin/api/users/${editingUser.id}/box/stop`, { method: 'POST', body: {} });
        boxDialog.close();
        toast(t('用户 Box 已停止'));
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
      const box = user.box;
      if (box) {
        const boxStateLabel = box.state === 'running'
          ? t('Box 运行中')
          : box.state === 'starting'
            ? t('Box 启动中')
            : box.state === 'error'
              ? t('Box 异常')
              : t('Box 按需休眠');
        badges.push(badge(`${boxStateLabel} · ${box.quota?.label || `${box.quota?.cpus ?? 2}核`}`, box.state === 'running' ? 'accent' : box.state === 'error' ? 'warn' : ''));
      }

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

      const boxBtn = button(t('Box 配置'), { size: 'sm' });
      boxBtn.onclick = () => {
        editingUser = user;
        const b = user.box || {};
        $('#user-box-title').textContent = t('“{0}”的独立 Box 配置', user.username);
        $('#user-box-summary').textContent = t('容器：{0} · 独立网络：{1} · 状态：{2}',
          b.containerName || '-', b.networkName || '-',
          b.state === 'running' ? t('运行中') : b.state === 'error' ? t('异常') : t('已休眠（按需拉起）'));
        boxForm.elements.image.value = b.image || hostBoxImage || '';
        boxForm.elements.preset.value = b.quota?.preset || 'standard';
        boxForm.elements.idleStopMinutes.value = String(b.quota?.idleStopMinutes ?? 30);
        boxForm.elements.enabled.checked = b.quota?.enabled !== false;
        boxStopBtn.hidden = b.state !== 'running';
        boxDialog.showModal();
      };
      actions.push(boxBtn);

      const pwdBtn = button(t('改密'), { size: 'sm' });
      pwdBtn.onclick = () => {
        editingUser = user;
        passwordForm.reset();
        $('#user-password-title').textContent = t('重置“{0}”密码', user.username);
        passwordDialog.showModal();
      };
      actions.push(pwdBtn);

      const clearDataBtn = button(t('清 Bot 数据'), { size: 'sm' });
      clearDataBtn.onclick = async () => {
        if (!(await confirmAction({
          title: t('清理用户“{0}”的 Bot 数据？', user.username),
          message: t('将永久删除该用户名下的所有 Bot、对话记录、记忆、资料库与画布，但会保留该用户的账号与登录凭证。'),
          action: t('清理数据'),
        }))) return;
        busy(clearDataBtn, async () => {
          try {
            const res = await api(`/admin/api/users/${user.id}/clear-data`, { method: 'POST', body: {} });
            toast(t('已清理该用户名下 {0} 个 Bot 及相关数据（账号已保留）', res.deletedAgents ?? 0));
            await load();
          } catch (error) { toast(error.message, true); }
        });
      };
      actions.push(clearDataBtn);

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
            if (!(await confirmAction({
              title: t('删除用户“{0}”？', user.username),
              message: t('该用户的账号、会话与设备将被立即撤销，且名下全部 Bot 数据（Bot、对话、记忆、资料库与独立 Box）将被永久删除且无法恢复。如只想清空数据请使用「清 Bot 数据」。'),
              action: t('永久删除'),
            }))) return;
            busy(delBtn, async () => {
              try {
                await api(`/admin/api/users/${user.id}`, { method: 'DELETE' });
                toast(t('用户及名下 Bot 数据已删除'));
                await load();
              } catch (error) { toast(error.message, true); }
            });
          };
          actions.push(delBtn);
        }
      }

      const meta = [user.createdAt ? t('创建于 {0}', new Date(user.createdAt).toLocaleDateString()) : ''];
      if (box) {
        meta.push(t('独立网络 {0} · 统一镜像 {1}', box.networkName, box.image));
      }
      return item({
        icon: 'shield',
        title: `${user.displayName || user.username} (@${user.username})`,
        badges,
        meta,
        actions,
      });
    });
    list.replaceChildren(...rows);
    const activeInvites = invites.filter(inv => inv.status === 'active');
    invitesSection.hidden = activeInvites.length === 0;
    if (activeInvites.length > 0) {
      inviteList.replaceChildren(...activeInvites.map(inv => {
        const revokeBtn = button(t('撤销'), { size: 'sm', variant: 'danger' });
        revokeBtn.onclick = () => busy(revokeBtn, async () => {
          try {
            await api(`/admin/api/invites/${inv.id}`, { method: 'DELETE' });
            toast(t('邀请已撤销'));
            await load();
          } catch (error) { toast(error.message, true); }
        });
        return item({
          icon: 'link',
          title: inv.note || (inv.role === 'admin' ? t('管理员邀请') : t('普通用户邀请')),
          badges: [
            badge(inv.role === 'admin' ? t('管理员') : t('普通用户'), inv.role === 'admin' ? 'accent' : ''),
            badge(inv.boxPreset === 'high' ? '4核 8G' : '2核 4G'),
          ],
          meta: [t('有效期至 {0}', new Date(inv.expiresAt).toLocaleString())],
          actions: [revokeBtn],
        });
      }));
    }
  }

  async function load() {
    if (currentUser?.role !== 'admin') {
      section.hidden = true;
      invitesSection.hidden = true;
      return;
    }
    try {
      const [res, invRes] = await Promise.all([
        api('/admin/api/users'),
        api('/admin/api/invites').catch(() => ({ invites: [] })),
      ]);
      users = res.users ?? [];
      invites = invRes.invites ?? [];
      hostBoxImage = res.boxImage || '';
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
        invitesSection.hidden = true;
        $('#user-pairing-panel').hidden = true;
        $('#user-invite-panel').hidden = true;
      }
    },
    reset() {
      users = [];
      invites = [];
      currentUser = null;
      loaded = false;
      section.hidden = true;
      invitesSection.hidden = true;
      $('#user-pairing-panel').hidden = true;
      $('#user-invite-panel').hidden = true;
    },
  };
}
