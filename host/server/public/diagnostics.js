import { t, html, locale } from './i18n.js';
import { $, node, badge, empty, errorText } from './ui.js';
import { icon } from './icons.js';

export function createDiagnosticsPage({ api, act, copy }) {
  const panel = $('[data-panel=diagnostics]');
  panel.innerHTML = html(`<header class="page-header"><h1>运行诊断</h1><div class="page-actions"><button id="diag-copy" class="btn" type="button">复制脱敏报告</button><button id="diag-refresh" class="icon-btn" type="button" aria-label="刷新">${icon('refresh')}</button></div></header>
    <p id="diag-error" class="error" role="alert" hidden></p>
    <section class="section"><div class="section-head"><h2 class="section-title">健康检查</h2></div><div id="diag-checks" class="card"></div></section>
    <section class="section"><div class="section-head"><h2 class="section-title">系统与进程资源</h2></div><div id="diag-runtime" class="card"></div></section>
    <section class="section"><div class="section-head"><h2 class="section-title">本地工具与 MCP 状态</h2></div><div id="diag-tools" class="card"></div></section>`);

  let pending = false;
  let lastReport = null;

  function kvRow(title, value, hint = '', badgeText = '', tone = '') {
    const row = node('div', 'row');
    const copyNode = node('span', 'row-copy');
    copyNode.append(node('span', 'row-title', title));
    if (hint) copyNode.append(node('span', 'row-hint', hint));
    const control = node('span', 'row-control auto');
    if (badgeText) control.append(badge(badgeText, tone));
    else control.append(node('span', 'row-value', value));
    row.append(copyNode, control);
    return row;
  }

  function render(data) {
    lastReport = data;
    const checks = data.checks ?? [];
    $('#diag-checks').replaceChildren(...(checks.length
      ? checks.map((c) => kvRow(t(c.label), '', c.detail, t(c.status === 'ok' ? '正常' : '注意'), c.status === 'ok' ? 'success' : 'warn'))
      : [empty(t('暂无诊断检查项'))]));

    const r = data.runtime ?? {};
    const mem = r.memoryBytes ?? {};
    const rssMb = mem.rss ? `${(mem.rss / (1024 * 1024)).toFixed(1)} MiB` : '—';
    const heapMb = mem.heapUsed ? `${(mem.heapUsed / (1024 * 1024)).toFixed(1)} MiB` : '—';
    const diskText = r.disk?.available
      ? `${(r.disk.freeBytes / (1024 * 1024 * 1024)).toFixed(2)} / ${(r.disk.totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
      : t('不可用');
    const statusFiles = [
      data.hostCore?.hostStatusFile?.available ? 'host-status.json' : null,
      data.hostCore?.mcpStatusFile?.available ? 'mcp-status.json' : null,
      data.hostCore?.automationsStatusFile?.available ? 'local-automations-status.json' : null,
    ].filter(Boolean);
    $('#diag-runtime').replaceChildren(
      kvRow(t('生成时间'), r.generatedAt ? new Date(r.generatedAt).toLocaleString(locale) : '—'),
      kvRow(t('Node 版本与架构'), `${r.nodeVersion || '—'} · ${r.platform || ''}/${r.arch || ''}`),
      kvRow(t('内存占用 (RSS / Heap)'), `${rssMb} / ${heapMb}`),
      kvRow(t('磁盘可用空间'), diskText),
      kvRow(t('Host 核心状态'), data.hostCore?.connected ? t('已连接') : t('未连接')),
      kvRow(t('状态文件'), statusFiles.length ? statusFiles.join(', ') : t('暂无记录')),
    );

    const toolsInfo = data.tools ?? {};
    const presets = toolsInfo.presets ?? [];
    const enabledPresets = presets.filter((p) => p.enabled).length;
    const toolRows = [
      kvRow(t('内置本地工具'), t('{0} 个', toolsInfo.builtinLocalTools?.length ?? 0), (toolsInfo.builtinLocalTools ?? []).join(', ')),
      kvRow(t('开源 MCP 预置'), t('{0}/{1} 已开启', enabledPresets, presets.length), presets.map((p) => p.id).join(', ')),
      kvRow(t('本地数据统计'), t('笔记 {0} · 画布 {1} · 技能 {2}', toolsInfo.noteCount ?? 0, toolsInfo.canvasCount ?? 0, toolsInfo.skillCount ?? 0)),
    ];
    for (const app of toolsInfo.apps ?? []) {
      const stateLabel = app.enabled ? (app.connectionStatus === 'error' ? t('连接异常') : t('已启用')) : t('已停用');
      const tone = app.enabled ? (app.connectionStatus === 'error' ? 'danger' : 'success') : '';
      toolRows.push(kvRow(app.name, '', `${app.id} · ${t('{0} 个工具', app.toolCount ?? 0)}`, stateLabel, tone));
    }
    $('#diag-tools').replaceChildren(...toolRows);
  }

  async function load() {
    if (pending) return;
    pending = true;
    try {
      const data = await api('/admin/api/diagnostics');
      $('#diag-error').hidden = true;
      render(data);
    } catch (error) {
      errorText('#diag-error', error);
    } finally {
      pending = false;
    }
  }

  $('#diag-refresh').addEventListener('click', (event) => act(event.currentTarget, load));
  $('#diag-copy').addEventListener('click', () => {
    if (lastReport) copy(JSON.stringify(lastReport, null, 2));
  });

  return {
    load,
    reset() {
      lastReport = null;
      $('#diag-checks').replaceChildren();
      $('#diag-runtime').replaceChildren();
      $('#diag-tools').replaceChildren();
    },
  };
}
