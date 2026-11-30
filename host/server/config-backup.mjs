// Redacted Host configuration snapshot export, validation, and selective restore.
// Never exports passwords, session tokens, device credentials, encryption keys, model API keys,
// connector secrets, or webhook signing keys.
import { createHash } from 'node:crypto';
import { check, jsonBody, sendJson } from './security.mjs';
import { validatePrompt } from './prompt-settings.mjs';

export const BACKUP_KIND = 'rokbot-host-config-backup';
export const BACKUP_SCHEMA_VERSION = 1;

export const BACKUP_SECTION_LABELS = Object.freeze({
  profile: '工作区资料',
  harness: '内置能力开关',
  notificationSettings: '通知偏好',
  autoCompaction: '自动压缩设置',
  suggestions: '输入建议与常用语',
  prompts: '自定义提示词',
  skills: '自定义技能',
  plugins: '应用与插件包',
  connectors: '连接器定义（不含密钥）',
  webhooks: 'Webhook 定义（不含密钥）',
});

const SECTION_KEYS = Object.keys(BACKUP_SECTION_LABELS);

function sha256Hex(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function summarizeSection(id, data) {
  if (id === 'profile') return { count: data?.displayName ? 1 : 0 };
  if (id === 'harness' || id === 'notificationSettings' || id === 'autoCompaction') {
    return { count: data && typeof data === 'object' ? Object.keys(data).length : 0 };
  }
  if (id === 'suggestions') {
    return { count: Array.isArray(data?.quickPhrases) ? data.quickPhrases.length : 0 };
  }
  if (id === 'prompts') {
    return { count: data && typeof data === 'object' ? Object.keys(data).length : 0 };
  }
  if (Array.isArray(data)) return { count: data.length };
  return { count: 0 };
}

/** Build the backup/restore controller around existing Host server stores. */
export function createConfigBackup({
  profile,
  harness,
  notificationSettings,
  autoCompactionSettings,
  suggestionsSettings,
  prompts,
  skills,
  plugins,
  connectors,
  webhooks,
}) {
  function exportSections() {
    const sections = {};
    if (profile) {
      const p = profile.current();
      sections.profile = { displayName: p.displayName, hostName: p.hostName, avatarDataUrl: p.avatarDataUrl ?? null };
    }
    if (harness) sections.harness = harness.current();
    if (notificationSettings) sections.notificationSettings = notificationSettings.current();
    if (autoCompactionSettings) {
      const c = autoCompactionSettings.current();
      sections.autoCompaction = c.stored ?? c;
    }
    if (suggestionsSettings) {
      const s = suggestionsSettings.current();
      sections.suggestions = {
        enabled: s.enabled,
        aiEnabled: s.aiEnabled,
        completionEnabled: s.completionEnabled,
        learningEnabled: s.learningEnabled,
        localCompletionEnabled: s.localCompletionEnabled,
        quickPhrases: s.quickPhrases ?? [],
      };
    }
    if (prompts) {
      sections.prompts = structuredClone(prompts.store.value.entries ?? {});
    }
    if (skills) {
      sections.skills = skills
        .list()
        .filter((item) => item.source === 'host')
        .map((item) => {
          const full = skills.get(item.id);
          return {
            id: full.id,
            name: full.name,
            description: full.description,
            enabled: full.enabled !== false,
            ...(full.localizedName ? { localizedName: full.localizedName } : {}),
            ...(full.localizedDescription ? { localizedDescription: full.localizedDescription } : {}),
            requiresTools: full.content?.requiresTools ?? [],
            files: (full.content?.files ?? []).map(({ path, encoding, content }) => ({ path, encoding, content })),
          };
        });
    }
    if (plugins) {
      sections.plugins = plugins.store.value.plugins.map((item) => ({
        id: item.id,
        enabled: Boolean(item.enabled),
        package: plugins.package(item.id),
      }));
    }
    if (connectors) {
      sections.connectors = connectors.store.data.connectors
        .filter((row) => !row.builtin && !row.pluginId)
        .map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          transport: row.transport,
          url: row.url,
          auth: {
            type: row.auth?.type ?? 'none',
            ...(row.auth?.headerName ? { headerName: row.auth.headerName } : {}),
            ...(row.auth?.authorizationUrl ? { authorizationUrl: row.auth.authorizationUrl } : {}),
            ...(row.auth?.tokenUrl ? { tokenUrl: row.auth.tokenUrl } : {}),
            ...(row.auth?.clientId ? { clientId: row.auth.clientId } : {}),
            ...(row.auth?.scopes ? { scopes: row.auth.scopes } : {}),
            ...(row.auth?.resource ? { resource: row.auth.resource } : {}),
            ...(row.auth?.issuer ? { issuer: row.auth.issuer } : {}),
          },
          enabled: row.enabled !== false,
          iconDataUrl: row.iconDataUrl ?? null,
          customInstructions: row.customInstructions ?? '',
        }));
    }
    if (webhooks) {
      sections.webhooks = webhooks.list().map((hook) => ({
        id: hook.id,
        name: hook.name,
        agentId: hook.agentId,
        prompt: hook.prompt,
        eventTypes: hook.eventTypes ?? [],
        ratePerMinute: hook.ratePerMinute ?? 30,
        enabled: hook.enabled !== false,
      }));
    }
    return sections;
  }

  function summary() {
    const sections = exportSections();
    return {
      redactedSecrets: true,
      excluded: ['auth.json', 'setup-key', 'connectors/encryption.key', 'model API keys', 'connector tokens', 'webhook signing keys'],
      sections: SECTION_KEYS.filter((id) => Object.hasOwn(sections, id)).map((id) => ({
        id,
        label: BACKUP_SECTION_LABELS[id],
        ...summarizeSection(id, sections[id]),
      })),
    };
  }

  function exportSnapshot() {
    const sections = exportSections();
    return {
      kind: BACKUP_KIND,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      brand: 'RokBot',
      exportedAt: new Date().toISOString(),
      redactedSecrets: true,
      sections,
      sha256: sha256Hex(sections),
    };
  }

  function validateBackup(backup) {
    check(backup && typeof backup === 'object' && !Array.isArray(backup), 400, '备份文件格式无效');
    check(backup.kind === BACKUP_KIND, 400, '不是有效的 RokBot Host 配置备份文件');
    check(backup.schemaVersion === BACKUP_SCHEMA_VERSION, 400, '不支持的备份文件版本');
    check(backup.sections && typeof backup.sections === 'object' && !Array.isArray(backup.sections), 400, '备份文件缺少配置分区');
    check(typeof backup.sha256 === 'string' && /^[a-f0-9]{64}$/.test(backup.sha256), 400, '备份文件缺少校验和');
    check(sha256Hex(backup.sections) === backup.sha256, 400, '备份文件校验和验证失败，文件可能已损坏或被修改');
    return backup;
  }

  function preview(backup) {
    const valid = validateBackup(backup);
    const sections = Object.keys(valid.sections)
      .filter((id) => SECTION_KEYS.includes(id))
      .map((id) => ({
        id,
        label: BACKUP_SECTION_LABELS[id],
        ...summarizeSection(id, valid.sections[id]),
      }));
    check(sections.length > 0, 400, '备份文件中没有可恢复的配置分区');
    return {
      valid: true,
      exportedAt: valid.exportedAt ?? null,
      redactedSecrets: Boolean(valid.redactedSecrets),
      sha256: valid.sha256,
      sections,
    };
  }

  async function restore(backup, requestedSections) {
    const valid = validateBackup(backup);
    const selected = Array.isArray(requestedSections) && requestedSections.length > 0
      ? requestedSections.filter((id) => SECTION_KEYS.includes(id) && Object.hasOwn(valid.sections, id))
      : Object.keys(valid.sections).filter((id) => SECTION_KEYS.includes(id));
    check(selected.length > 0, 400, '请至少选择一个要恢复的配置分区');

    const restored = [];
    const skipped = [];
    const errors = [];

    for (const id of selected) {
      const payload = valid.sections[id];
      try {
        if (id === 'profile' && profile) {
          await profile.save(payload, { allowHostName: true });
          restored.push(id);
        } else if (id === 'harness' && harness) {
          await harness.save(payload);
          restored.push(id);
        } else if (id === 'notificationSettings' && notificationSettings) {
          await notificationSettings.save(payload);
          restored.push(id);
        } else if (id === 'autoCompaction' && autoCompactionSettings) {
          await autoCompactionSettings.save(payload);
          restored.push(id);
        } else if (id === 'suggestions' && suggestionsSettings) {
          await suggestionsSettings.updateSettings(payload);
          restored.push(id);
        } else if (id === 'prompts' && prompts) {
          check(payload && typeof payload === 'object' && !Array.isArray(payload), 400, 'Invalid prompts backup');
          for (const [promptKey, entry] of Object.entries(payload)) {
            check(typeof promptKey === 'string' && Array.isArray(entry?.revisions), 400, 'Invalid prompt entry');
            for (const rev of entry.revisions) validatePrompt(rev?.content);
          }
          await prompts.store.mutate((state) => {
            for (const [promptKey, entry] of Object.entries(payload)) {
              state.entries[promptKey] = structuredClone(entry);
            }
          });
          restored.push(id);
        } else if (id === 'skills' && skills) {
          check(Array.isArray(payload), 400, 'Invalid skills backup');
          for (const item of payload) {
            await skills.publish(item, 'host');
          }
          restored.push(id);
        } else if (id === 'plugins' && plugins) {
          check(Array.isArray(payload), 400, 'Invalid plugins backup');
          for (const item of payload) {
            if (!item?.package) continue;
            await plugins.publish(item.package);
            const row = connectors?.store?.data?.connectors?.find((c) => c.id === item.package.id);
            if (typeof item.enabled === 'boolean' && (!item.enabled || !row?.installed)) {
              await plugins.update(item.package.id, { enabled: item.enabled });
            }
          }
          restored.push(id);
        } else if (id === 'connectors' && connectors) {
          check(Array.isArray(payload), 400, 'Invalid connectors backup');
          for (const item of payload) {
            const existing = connectors.store.data.connectors.find((c) => c.id === item?.id);
            check(!existing || (!existing.builtin && !existing.pluginId), 400, '不能通过连接器分区覆盖内置或插件应用');
            await connectors.store.save(item, existing ? existing.id : undefined);
            if (typeof item?.customInstructions === 'string') {
              await connectors.store.update(connectors.resolve(item.id), (row) => {
                row.customInstructions = item.customInstructions;
              });
            }
          }
          restored.push(id);
        } else if (id === 'webhooks' && webhooks) {
          check(Array.isArray(payload), 400, 'Invalid webhooks backup');
          for (const item of payload) {
            const existing = webhooks.store.value.hooks.find((h) => h.id === item?.id && h.agentId === item?.agentId);
            await webhooks.save(item, existing ? existing.id : undefined);
          }
          restored.push(id);
        } else {
          skipped.push(id);
        }
      } catch (err) {
        errors.push({ section: id, error: err?.message ?? String(err) });
      }
    }

    return { ok: errors.length === 0, restored, skipped, errors };
  }

  return { summary, exportSnapshot, preview, restore };
}

/** Handle `/admin/api/backup/*` routes. */
export async function backupAdmin(request, response, path, configBackup) {
  if (!path.startsWith('/admin/api/backup')) return false;
  const method = request.method;
  if (path === '/admin/api/backup/summary' && method === 'GET') {
    sendJson(response, 200, configBackup.summary());
    return true;
  }
  if (path === '/admin/api/backup/export' && method === 'POST') {
    await jsonBody(request, 64 * 1024, { allowEmpty: true });
    sendJson(response, 200, configBackup.exportSnapshot());
    return true;
  }
  if (path === '/admin/api/backup/preview' && method === 'POST') {
    const body = await jsonBody(request, 15 * 1024 * 1024);
    sendJson(response, 200, configBackup.preview(body?.backup ?? body));
    return true;
  }
  if (path === '/admin/api/backup/restore' && method === 'POST') {
    const body = await jsonBody(request, 15 * 1024 * 1024);
    sendJson(response, 200, await configBackup.restore(body?.backup ?? body, body?.sections));
    return true;
  }
  return false;
}
