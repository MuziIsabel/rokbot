import { t, html, locale } from './i18n.js';
import { $, node, badge, empty, confirmAction, errorText } from './ui.js';
import { icon } from './icons.js';

export function createBackupPage({ api, act, toast }) {
  const panel = $('[data-panel=backup]');
  panel.innerHTML = html(`<header class="page-header"><h1>配置备份与恢复</h1><div class="page-actions"><button id="backup-refresh" class="icon-btn" type="button" aria-label="刷新">${icon('refresh')}</button><button id="backup-export" class="btn btn-primary" type="button">导出配置快照</button></div></header>
    <section class="section">
      <div class="section-head"><h2 class="section-title">当前可备份配置</h2><p class="section-hint">快照仅包含非敏感配置，自动排除管理员密码、设备凭证、模型 API Key、连接器令牌与 Webhook 密钥。</p></div>
      <p id="backup-error" class="error" role="alert" hidden></p>
      <div id="backup-summary" class="card"></div>
    </section>
    <section class="section">
      <div class="section-head"><h2 class="section-title">从备份快照恢复</h2><p class="section-hint">选择此前导出的 JSON 快照文件，校验完整性并勾选要恢复的分区。</p></div>
      <div class="card">
        <div class="row">
          <span class="row-copy"><span class="row-title">选择快照文件</span><span class="row-hint">仅支持 RokBot Host 导出的 .json 配置快照</span></span>
          <span class="row-control auto"><input id="backup-file" type="file" accept=".json,application/json" hidden /><button id="backup-choose" class="btn" type="button">选择文件</button></span>
        </div>
        <div id="backup-preview-box" hidden></div>
      </div>
    </section>`);

  let pending = false;
  let loadedBackup = null;

  function renderSummary(data) {
    const sections = data?.sections ?? [];
    if (!sections.length) {
      $('#backup-summary').replaceChildren(empty(t('暂无可导出的配置分区')));
      return;
    }
    $('#backup-summary').replaceChildren(...sections.map((section) => {
      const row = node('div', 'row');
      const copyNode = node('span', 'row-copy');
      copyNode.append(node('span', 'row-title', t(section.label)));
      const control = node('span', 'row-control auto');
      control.append(node('span', 'row-value', t('{0} 项', section.count ?? 0)));
      row.append(copyNode, control);
      return row;
    }));
  }

  function renderPreview(preview) {
    const box = $('#backup-preview-box');
    box.replaceChildren();
    box.hidden = false;
    const when = preview.exportedAt ? new Date(preview.exportedAt).toLocaleString(locale) : '—';
    const metaRow = node('div', 'row');
    const copyNode = node('span', 'row-copy');
    copyNode.append(node('span', 'row-title', t('校验通过')), node('span', 'row-hint', t('导出时间：{0}', when)));
    metaRow.append(copyNode, badge(t('校验和正常'), 'success'));
    box.append(metaRow);

    const checkboxes = [];
    for (const section of preview.sections ?? []) {
      const label = node('label', 'row');
      const copyPart = node('span', 'row-copy');
      copyPart.append(node('span', 'row-title', t(section.label)), node('span', 'row-hint', t('{0} 项', section.count ?? 0)));
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = true;
      input.value = section.id;
      checkboxes.push(input);
      label.append(copyPart, input);
      box.append(label);
    }

    const actionsRow = node('div', 'row');
    const restoreBtn = node('button', 'btn btn-primary', t('恢复所选配置'));
    restoreBtn.type = 'button';
    restoreBtn.onclick = () => act(restoreBtn, async () => {
      const chosen = checkboxes.filter((c) => c.checked).map((c) => c.value);
      if (!chosen.length) throw new Error(t('请至少选择一个要恢复的配置分区'));
      if (!await confirmAction({ title: t('确认恢复选中的配置分区？'), message: t('已有同 ID 配置会被备份内容覆盖，不会改动密钥与登录密码。'), action: t('开始恢复'), danger: false })) return;
      const result = await api('/admin/api/backup/restore', {
        method: 'POST',
        body: { backup: loadedBackup, sections: chosen },
      });
      if (result.errors?.length) {
        toast(t('部分分区恢复失败：{0}', result.errors.map((e) => e.section).join(', ')), true);
      } else {
        toast(t('已恢复 {0} 个配置分区', result.restored?.length ?? 0));
      }
      await load();
    });
    actionsRow.append(node('span', 'row-copy'), restoreBtn);
    box.append(actionsRow);
  }

  async function load() {
    if (pending) return;
    pending = true;
    try {
      const data = await api('/admin/api/backup/summary');
      $('#backup-error').hidden = true;
      renderSummary(data);
    } catch (error) {
      errorText('#backup-error', error);
    } finally {
      pending = false;
    }
  }

  $('#backup-refresh').addEventListener('click', (event) => act(event.currentTarget, load));
  $('#backup-export').addEventListener('click', (event) => act(event.currentTarget, async () => {
    const snapshot = await api('/admin/api/backup/export', { method: 'POST', body: {} });
    const blob = new Blob([`${JSON.stringify(snapshot, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `rokbot-host-config-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(t('配置快照已导出'));
  }));
  $('#backup-choose').addEventListener('click', () => $('#backup-file').click());
  $('#backup-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const preview = await api('/admin/api/backup/preview', { method: 'POST', body: { backup: parsed } });
      loadedBackup = parsed;
      renderPreview(preview);
    } catch (error) {
      loadedBackup = null;
      $('#backup-preview-box').hidden = true;
      toast(error.message, true);
    }
  });

  return {
    load,
    reset() {
      loadedBackup = null;
      $('#backup-preview-box').hidden = true;
      $('#backup-preview-box').replaceChildren();
    },
  };
}
