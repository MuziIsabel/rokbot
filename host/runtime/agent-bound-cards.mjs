// Card actions (secret, widget, user-form, credential cards) bound to the Bot they came from.
//
// The 2bb5e41 kernel handles a card action as `await sessions.ensureActionTarget(agentId)` and then
// looks the card up with the module-level `findEntry(entryId)`, which reads the single in-memory
// transcript mirror of whichever Bot is active at that moment. Card ids are positional
// (`t{turn}s{index}`), so several Bots running the same flow have cards with the same id. When
// actions for different Bots overlap, the active Bot has already been switched by the other call
// before the lookup runs: the value is stored under the other Bot's card (its secret name), or the
// lookup finds nothing and the action returns as if it had succeeded.
//
// This module:
//   - serializes "switch to the Bot, then look the card up" per Host, and makes every activation
//     (client chat switches included) wait for a running lookup, so the mirror cannot change under
//     it (`withAgentActionTarget`);
//   - replaces `submitSecret` with a version that reads the card from the submitting Bot's own
//     session store and stamps it there, never through the shared mirror;
//   - checks that a card exists in the submitting Bot before the kernel's widget / form /
//     credential handlers run, and logs every rejected action instead of returning silently;
//   - keys the kernel's per-entry form latch by Bot as well, so two Bots' cards with the same id
//     no longer drop each other's submission.
import { AsyncLocalStorage } from 'node:async_hooks';

const INSTALLED = Symbol('rokbot.agentBoundCards');
const SECRET_SAVE_REFUSED = 'secret-request/save-refused';
const SECRET_STORE_FAILED_TITLE = 'Could not store the secret';
const LOCK_MAX_MS = 20_000;

const actionContext = new AsyncLocalStorage();
const locks = new WeakMap();

function lockFor(sessions) {
  let lock = locks.get(sessions);
  if (!lock) {
    let tail = Promise.resolve();
    lock = {
      acquire() {
        let release;
        const held = new Promise((resolve) => { release = resolve; });
        const ready = tail.then(() => release);
        tail = tail.then(() => held);
        return ready;
      },
    };
    locks.set(sessions, lock);
  }
  return lock;
}

/** Thrown when a card action cannot be tied to the Bot it was sent for. */
export class CardTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CardTargetError';
  }
}

function logger(tm) {
  return (message, level = 'warn') => {
    const text = `[rokbot:cards] ${message}`;
    if (typeof tm?.hostLog === 'function') tm.hostLog(text, level);
    else console.warn(text);
  };
}

/**
 * Run `fn(session)` with `agentId` active and its transcript in the in-memory mirror. Other card
 * actions and every session activation wait until `fn` returns or calls `release()` (sendPrompt
 * does, see below), so a lookup in `fn` sees this Bot's cards only.
 */
export async function withAgentActionTarget(tm, agentId, fn) {
  const sessions = tm.sessions;
  const current = actionContext.getStore();
  if (current?.sessions === sessions && current.held) {
    // Already inside a card action on this Host (nested handler): reuse its hold.
    await sessions.ensureActionTarget(agentId);
    const session = sessions.activeSession;
    if (session?.id !== agentId || sessions.inMemoryTranscriptAgentId !== agentId) {
      throw new CardTargetError(`could not make ${agentId} the action target (active ${session?.id ?? 'none'})`);
    }
    return await fn(session, current.release);
  }
  const release = await lockFor(sessions).acquire();
  const token = { sessions, held: true };
  let timer;
  token.release = () => {
    if (!token.held) return;
    token.held = false;
    clearTimeout(timer);
    release();
  };
  timer = setTimeout(() => {
    logger(tm)(`card action for ${agentId} held the action target for ${LOCK_MAX_MS} ms; releasing it`);
    token.release();
  }, LOCK_MAX_MS);
  timer.unref?.();
  try {
    return await actionContext.run(token, async () => {
      await sessions.ensureActionTarget(agentId);
      const session = sessions.activeSession;
      if (session?.id !== agentId || sessions.inMemoryTranscriptAgentId !== agentId) {
        throw new CardTargetError(`could not make ${agentId} the action target (active ${session?.id ?? 'none'})`);
      }
      return await fn(session, token.release);
    });
  } finally {
    token.release();
  }
}

/** Release the action target held by the current card action (if any) before a long step. */
function releaseHeldTarget(sessions) {
  const token = actionContext.getStore();
  if (token?.sessions === sessions) token.release();
}

function entryOf(session, entryId) {
  if (typeof session?.db?.getEntryById === 'function') return session.db.getEntryById(entryId) ?? null;
  return session?.db?.getTranscriptEntries?.().find((entry) => entry?.id === entryId) ?? null;
}

function secretRefusal(library, message) {
  const StoreFailed = library?.getHostKernelRecoveryBindings?.()?.SandSecretStoreFailedError;
  let error;
  if (typeof StoreFailed === 'function') {
    error = new StoreFailed();
    error.message = message;
  } else {
    error = new Error(message);
    error.failureCode = SECRET_SAVE_REFUSED;
  }
  return error;
}

async function withLease(sessions, agentId, fn) {
  if (typeof sessions.leaseBackgroundSession !== 'function') return await fn(sessions.liveSessions?.get?.(agentId) ?? sessions.activeSession);
  const leased = await sessions.leaseBackgroundSession(agentId);
  try {
    return await fn(leased.session);
  } finally {
    leased[Symbol.dispose]?.();
  }
}

/**
 * submitSecret bound to `agentId`: the card is read from and stamped in that Bot's own session
 * (pinned for the whole call), the value is routed with that Bot's card target, and a card that is
 * not in that Bot is refused with an error the client shows.
 */
function agentBoundSubmitSecret(tm, responses, library, log) {
  return async function submitSecret(entryId, value, agentId) {
    const trimmed = String(value ?? '').trim();
    if (trimmed.length === 0) {
      log(`submitSecret ${entryId}: empty value, nothing saved`);
      return;
    }
    const sessions = tm.sessions;
    let targetId = agentId;
    if (targetId == null) targetId = sessions.activeSession?.id;
    if (targetId == null) throw secretRefusal(library, 'No Bot is selected; the secret was not saved.');
    // Keep the kernel's side effect (the submitting Bot becomes the active one), serialized.
    if (agentId != null) {
      try {
        await withAgentActionTarget(tm, agentId, async () => {});
      } catch (error) {
        // The card is read from this Bot's own session below; switching is only a side effect.
        if (!(error instanceof CardTargetError)) throw error;
        log(`submitSecret ${entryId}: ${error.message}; saving from the Bot's own session`);
      }
    }
    await withLease(sessions, targetId, async (session) => {
      if (session == null || session.id !== targetId) {
        throw secretRefusal(library, 'This Bot is not available; the secret was not saved.');
      }
      const entry = entryOf(session, entryId);
      if (entry == null || entry.kind !== 'send-message' || entry.message?.type !== 'secret-request') {
        log(`submitSecret: card ${entryId} is not a secret request in ${targetId}; nothing saved`);
        throw secretRefusal(library, 'This secret request is not in this Bot\'s chat; the secret was not saved.');
      }
      if (entry.secretProvided === true) {
        log(`submitSecret: card ${entryId} in ${targetId} was already answered; nothing saved`, 'info');
        return;
      }
      const target = entry.message.secretRequest?.target;
      if (!target || !(await responses.routeSecret(session.id, target, trimmed))) {
        tm.trayErrors?.pushError?.({
          agentId: session.id,
          title: SECRET_STORE_FAILED_TITLE,
          titleKind: 'secret_store_failed',
          errorKind: 'secret_store_failed',
        });
        const StoreFailed = library?.getHostKernelRecoveryBindings?.()?.SandSecretStoreFailedError;
        throw typeof StoreFailed === 'function' ? new StoreFailed() : secretRefusal(library, 'The secret could not be applied to the box environment.');
      }
      const markProvided = (item) => (item.kind === 'send-message' ? { ...item, secretProvided: true, wakeOutcomeUnseen: true } : item);
      const persisted = session.db.updateTranscriptEntry(entryId, markProvided);
      if (persisted == null) log(`submitSecret: saved, but could not stamp card ${entryId} in ${targetId}`);
      if (typeof tm.draftSends?.emitDraftEntryUpdate === 'function') {
        // Updates the mirror only while this Bot's transcript is the one on screen.
        tm.draftSends.emitDraftEntryUpdate(session, entryId, markProvided);
      } else if (persisted != null) {
        tm.roster?.emit?.({ type: 'updated', entry: persisted }, session.id);
      }
    });
  };
}

/**
 * Wrap a kernel handler that looks a card up in the mirror after ensureActionTarget. `entryIdOf`
 * picks the card id from the arguments (or null when the handler has none); `rejected` is what the
 * handler returns for a card it does not accept.
 */
function guardCardHandler(tm, owner, name, { agentIdOf, entryIdOf, rejected, log }) {
  const original = owner?.[name];
  if (typeof original !== 'function') return false;
  const bound = original.bind(owner);
  owner[name] = async function agentBoundCardHandler(...args) {
    const agentId = agentIdOf(args);
    if (agentId == null) return await bound(...args);
    try {
      return await withAgentActionTarget(tm, agentId, async (session) => {
        const entryId = entryIdOf(args);
        if (entryId != null && entryOf(session, entryId) == null) {
          log(`${name}: card ${entryId} is not in ${agentId}; rejected`);
          return rejected;
        }
        return await bound(...args);
      });
    } catch (error) {
      if (error instanceof CardTargetError) {
        log(`${name}: ${error.message}; rejected`);
        return rejected;
      }
      throw error;
    }
  };
  return true;
}

/** The kernel's per-entry form latch, keyed by Bot as well (ids repeat across Bots). */
function agentScopedLatch() {
  const keys = new Set();
  const key = (entryId) => `${formAgent.getStore() ?? ''}\u0000${entryId}`;
  return {
    has: (entryId) => keys.has(key(entryId)),
    add(entryId) { keys.add(key(entryId)); return this; },
    delete: (entryId) => keys.delete(key(entryId)),
    clear: () => keys.clear(),
    get size() { return keys.size; },
  };
}
const formAgent = new AsyncLocalStorage();

function bindUserForms(tm, library, log) {
  const forms = tm.userFormResponses;
  if (!forms || typeof forms.locatePendingForm !== 'function') return;
  const parseAgentId = typeof library?.parseAgentId === 'function' ? library.parseAgentId : (value) => value;
  forms.locatePendingForm = async function locatePendingForm(entryId, agentId) {
    if (agentId == null) {
      log(`user form ${entryId}: no Bot given; rejected`);
      return null;
    }
    try {
      return await withAgentActionTarget(tm, agentId, async (session) => {
        const entry = entryOf(session, entryId);
        if (entry == null || entry.kind !== 'send-message' || entry.message?.type !== 'user-form') {
          log(`user form ${entryId} is not in ${agentId}; rejected`);
          return null;
        }
        if (entry.formResolution != null) {
          log(`user form ${entryId} in ${agentId} is already ${entry.formResolution}; ignored`, 'info');
          return null;
        }
        return {
          session,
          form: entry.message.formRequest,
          requestId: entry.formRequestId,
          entryTimestampMs: entry.timestampMs,
          memberAgentId: tm.groupChat?.isGroupSession?.(session) ? parseAgentId(entry.author?.id) ?? undefined : undefined,
        };
      });
    } catch (error) {
      if (error instanceof CardTargetError) {
        log(`user form ${entryId}: ${error.message}; rejected`);
        return null;
      }
      throw error;
    }
  };
  if (forms.entryIdsLatchedUntilResolutionStamp instanceof Set) {
    forms.entryIdsLatchedUntilResolutionStamp = agentScopedLatch();
  }
  for (const name of ['submitUserForm', 'dismissUserForm']) {
    const original = forms[name];
    if (typeof original !== 'function') continue;
    const bound = original.bind(forms);
    forms[name] = (args) => formAgent.run(args?.agentId ?? null, () => bound(args));
  }
}

/** Install on a transcript manager (the transcript extension's api). Idempotent. */
export function installAgentBoundCards(tm, { library } = {}) {
  const sessions = tm?.sessions;
  const responses = tm?.widgetResponses;
  if (!sessions || typeof sessions.ensureActionTarget !== 'function' || !responses) return false;
  if (tm[INSTALLED]) return true;
  const log = logger(tm);

  // Every activation (client chat switches, deferred window activations) waits for a card lookup.
  if (typeof sessions.activateSession === 'function') {
    const activate = sessions.activateSession.bind(sessions);
    sessions.activateSession = async (...args) => {
      const token = actionContext.getStore();
      if (token?.sessions === sessions && token.held) return await activate(...args);
      const release = await lockFor(sessions).acquire();
      try {
        return await activate(...args);
      } finally {
        release();
      }
    };
  }
  // sendPrompt binds itself to its agentId and may run a whole turn: never hold the target over it.
  if (typeof tm.sendPrompt === 'function') {
    const sendPrompt = tm.sendPrompt.bind(tm);
    tm.sendPrompt = (...args) => {
      releaseHeldTarget(sessions);
      return sendPrompt(...args);
    };
  }

  if (typeof responses.submitSecret === 'function' && typeof responses.routeSecret === 'function') {
    responses.submitSecret = agentBoundSubmitSecret(tm, responses, library, log);
  }
  guardCardHandler(tm, responses, 'respondToWidget', {
    agentIdOf: (args) => args[2], entryIdOf: (args) => args[0] ?? null, rejected: { accepted: false }, log,
  });
  guardCardHandler(tm, responses, 'dismissWidget', {
    agentIdOf: (args) => args[0]?.agentId, entryIdOf: (args) => args[0]?.entryId ?? null, rejected: { accepted: false }, log,
  });
  guardCardHandler(tm, responses, 'storeSecret', {
    agentIdOf: (args) => (args[0]?.kind === 'box-env' ? null : args[2]), entryIdOf: () => null, rejected: false, log,
  });
  guardCardHandler(tm, responses, 'getOpenCredentialRequest', {
    agentIdOf: (args) => args[0]?.agentId, entryIdOf: (args) => args[0]?.entryId ?? null, rejected: null, log,
  });
  guardCardHandler(tm, responses, 'resolveCredentialRequest', {
    agentIdOf: (args) => args[0]?.agentId, entryIdOf: (args) => args[0]?.entryId ?? null, rejected: false, log,
  });
  guardCardHandler(tm, responses, 'reactToMessage', {
    agentIdOf: (args) => args[2], entryIdOf: (args) => args[0] ?? null, rejected: undefined, log,
  });
  bindUserForms(tm, library, log);
  tm[INSTALLED] = true;
  return true;
}

/**
 * The kernel's BoxSecretsApplier.setSecret waits for its own write's generation, then returns
 * getStatus(), whose isApplied compares the applied generation with the newest desired one. When
 * another write started meanwhile, a write that did reach the box reports "not applied" and the
 * card shows SandSecretStoreFailedError. Every later write carries this one's key (they build on
 * the current secrets), so for an overlapped write wait until the newest generation is applied and
 * answer from that, provided the key is still there.
 */
export function installOwnWriteSecretStatus(api, { log = () => {} } = {}) {
  if (!api || typeof api.setSecret !== 'function' || api[INSTALLED]) return api;
  const setSecret = api.setSecret.bind(api);
  let started = 0;
  api.setSecret = async (secret) => {
    const mine = ++started;
    const status = await setSecret(secret);
    if (status?.isApplied || started === mine || typeof api.waitUntilApplied !== 'function') return status;
    if (!status?.cardKeys?.includes?.(secret?.name)) return status;
    // waitUntilApplied has the same comparison, so repeat while newer writes keep arriving.
    let settled = status;
    for (let round = 0; round < 3 && !settled?.isApplied; round += 1) {
      const before = started;
      settled = await api.waitUntilApplied();
      if (started === before) break;
    }
    if (settled?.isApplied) log('box secrets: an overlapping write was confirmed with the newer generation');
    return settled?.cardKeys?.includes?.(secret?.name) ? settled : status;
  };
  api[INSTALLED] = true;
  return api;
}
