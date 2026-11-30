// Role-based UI locks for inherited Host configuration and admin-only panels/tabs.
// Pure ES module with no top-level DOM side effects so tests can import it directly.

export const ADMIN_ONLY_PAGES = new Set(['clients']);

export const ADMIN_ONLY_TABS = new Set([
  'devices/network',
  'devices/execution',
  'devices/federation',
  'bots/apps',
  'bots/sharing',
  'bots/migrate',
]);

// Panels whose configuration is entirely Host-wide (inherited read-only or admin-only).
export const INHERITED_READONLY_PANELS = new Set([
  'model',
  'speech',
  'media',
  'web-services',
  'harness',
  'skills',
  'prompts',
  'webhooks',
  'apps',
  'network',
  'execution',
  'federation',
  'updates',
  'web-client',
  'sharing',
  'migrate',
  // Diagnostics and the redacted config backup arrived with #77: Host-wide, so members never see them.
  'diagnostics',
  'backup',
]);

// Mixed panels that combine user-owned sections with Host-wide inherited sections.
export const INHERITED_READONLY_SCOPES = {
  devices: ['section.section:has(#notification-frequency)', '#push-form'],
  general: ['#profile-form [name="hostName"]'],
};

// Tabs where the inherited read-only banner should be shown to member users.
export const INHERITED_READONLY_TABS = new Set([
  'models/providers',
  'models/routing',
  'models/speech',
  'models/media',
  'models/web',
  'devices/notify',
  'bots/harness',
  'bots/skills',
  'bots/prompts',
  'bots/webhooks',
]);

// Panels that are per-user or read-only status views (not globally locked as a whole panel).
export const PER_USER_OR_SYSTEM_PANELS = new Set([
  'overview',
  'usage',
  'devices',
  'general',
  'system',
  'users',
]);

export const READONLY_CONTROL_SELECTOR = 'button, input, textarea, select, sand-select';
export const READONLY_ALLOWED_SELECTOR = [
  '[data-close]',
  '#prompt-select',
  '#prompt-compare',
  '#prompt-refresh',
  '#hook-refresh',
  '#refresh-routing',
  '#refresh-model-bots',
].join(', ');

const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'password',
  'url',
  'email',
  'search',
  'tel',
  'number',
]);

const isTextLike = el => {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea') return true;
  if (tag !== 'input') return false;
  return TEXT_INPUT_TYPES.has(String(el.type || 'text').toLowerCase());
};

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function isControlAllowedInReadonly(el) {
  return Boolean(el?.matches?.(READONLY_ALLOWED_SELECTOR));
}

export function lockControl(el) {
  if (!el || isControlAllowedInReadonly(el)) return;
  if (!el.hasAttribute('data-inherited-readonly')) {
    el.dataset.inheritedWasDisabled = el.disabled ? '1' : '0';
    el.dataset.inheritedHadDisabledAttr = el.hasAttribute('disabled') ? '1' : '0';
    el.dataset.inheritedWasTabIndex = el.hasAttribute('tabindex') ? el.getAttribute('tabindex') ?? '' : '';
    if (isTextLike(el)) {
      el.dataset.inheritedWasReadonly = el.readOnly ? '1' : '0';
      el.dataset.inheritedHadReadonlyAttr = el.hasAttribute('readonly') ? '1' : '0';
    }
    el.setAttribute('data-inherited-readonly', '1');
  }
  if (!el.disabled) el.disabled = true;
  if (!el.hasAttribute('disabled')) el.setAttribute('disabled', '');
  if (el.getAttribute('aria-disabled') !== 'true') el.setAttribute('aria-disabled', 'true');
  if (el.tabIndex !== -1) el.tabIndex = -1;
  if (isTextLike(el)) {
    if (!el.readOnly) el.readOnly = true;
    if (!el.hasAttribute('readonly')) el.setAttribute('readonly', '');
  }
}

export function unlockControl(el) {
  if (!el || !el.hasAttribute('data-inherited-readonly')) return;
  const wasDisabled = el.dataset.inheritedWasDisabled === '1';
  const hadDisabledAttr = el.dataset.inheritedHadDisabledAttr === '1';
  el.disabled = wasDisabled;
  if (!hadDisabledAttr && !wasDisabled) el.removeAttribute('disabled');
  if (!wasDisabled) el.removeAttribute('aria-disabled');
  if (hasOwn(el.dataset, 'inheritedWasTabIndex')) {
    const prev = el.dataset.inheritedWasTabIndex;
    if (prev === '') el.removeAttribute('tabindex');
    else el.setAttribute('tabindex', prev);
  }
  if (hasOwn(el.dataset, 'inheritedWasReadonly')) {
    const wasReadonly = el.dataset.inheritedWasReadonly === '1';
    const hadReadonlyAttr = el.dataset.inheritedHadReadonlyAttr === '1';
    el.readOnly = wasReadonly;
    if (!hadReadonlyAttr && !wasReadonly) el.removeAttribute('readonly');
  }
  el.removeAttribute('data-inherited-readonly');
  delete el.dataset.inheritedWasDisabled;
  delete el.dataset.inheritedHadDisabledAttr;
  delete el.dataset.inheritedWasTabIndex;
  delete el.dataset.inheritedWasReadonly;
  delete el.dataset.inheritedHadReadonlyAttr;
}

function collectScopeNodes(root) {
  const scopes = [];
  for (const id of INHERITED_READONLY_PANELS) {
    const panel = root.querySelector(`[data-panel="${id}"]`);
    if (panel) scopes.push(panel);
  }
  for (const [panelId, selectors] of Object.entries(INHERITED_READONLY_SCOPES)) {
    const panel = root.querySelector(`[data-panel="${panelId}"]`);
    if (!panel) continue;
    for (const selector of selectors) {
      for (const node of panel.querySelectorAll(selector)) {
        scopes.push(node);
      }
    }
  }
  return scopes;
}

export function applyReadonlyLocks(root, isMember) {
  if (!root) return;
  const scopes = collectScopeNodes(root);
  const activeScopes = new Set(isMember ? scopes : []);

  for (const el of root.querySelectorAll('[data-inherited-readonly-scope="1"]')) {
    if (!activeScopes.has(el)) el.removeAttribute('data-inherited-readonly-scope');
  }

  if (!isMember) {
    for (const el of root.querySelectorAll('[data-inherited-readonly="1"]')) unlockControl(el);
    return;
  }

  const lockedSet = new Set();
  for (const scope of scopes) {
    scope.setAttribute('data-inherited-readonly-scope', '1');
    const candidates = scope.matches(READONLY_CONTROL_SELECTOR)
      ? [scope, ...scope.querySelectorAll(READONLY_CONTROL_SELECTOR)]
      : scope.querySelectorAll(READONLY_CONTROL_SELECTOR);
    for (const control of candidates) {
      if (isControlAllowedInReadonly(control)) continue;
      lockedSet.add(control);
      lockControl(control);
    }
  }
  for (const el of root.querySelectorAll('[data-inherited-readonly="1"]')) {
    if (!lockedSet.has(el)) unlockControl(el);
  }
}

export function createRoleLockController(root) {
  let memberActive = false;
  let applying = false;
  let observer = null;
  let listenersBound = false;

  const blockEvent = event => {
    if (!memberActive || !root) return;
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    if (!target) return;
    const scope = target.closest('[data-inherited-readonly-scope="1"]');
    if (!scope) return;
    const control = target.closest(READONLY_CONTROL_SELECTOR);
    if (control && isControlAllowedInReadonly(control)) return;
    if (event.type === 'keydown' && ['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key)) {
      if (!control || !control.hasAttribute('data-inherited-readonly')) return;
      if (event.key === 'Tab' || event.key === 'Escape') return;
    }
    if (!control && target.closest('summary')) return;
    if (control || event.type === 'submit' || target.closest('label.row, label.field, label.check, label.chip')) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  const bindListeners = () => {
    if (listenersBound || !root) return;
    listenersBound = true;
    for (const type of ['click', 'mousedown', 'pointerdown', 'keydown', 'beforeinput', 'input', 'change', 'submit']) {
      root.addEventListener(type, blockEvent, true);
    }
  };

  const sync = isMember => {
    memberActive = Boolean(isMember);
    if (!root) return;
    bindListeners();
    applying = true;
    try {
      applyReadonlyLocks(root, memberActive);
    } finally {
      applying = false;
    }
    const ObserverCtor = globalThis.MutationObserver;
    if (memberActive && ObserverCtor) {
      if (!observer) {
        observer = new ObserverCtor(mutations => {
          if (applying || !memberActive) return;
          const touched = mutations.some(m =>
            m.type === 'childList'
            || (m.type === 'attributes' && ['disabled', 'readonly'].includes(m.attributeName)),
          );
          if (!touched) return;
          applying = true;
          try {
            applyReadonlyLocks(root, true);
          } finally {
            applying = false;
          }
        });
      }
      observer.disconnect();
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'readonly'],
      });
    } else if (observer) {
      observer.disconnect();
    }
  };

  return {
    sync,
    disconnect() {
      memberActive = false;
      if (observer) observer.disconnect();
      if (root) {
        applying = true;
        try {
          applyReadonlyLocks(root, false);
        } finally {
          applying = false;
        }
      }
    },
  };
}
