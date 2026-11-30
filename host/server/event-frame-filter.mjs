/**
 * Narrows one frame of the Host's /events stream to what the subscribing user may see.
 *
 * The core emits every frame to every subscriber as `{ channel, payload }` and puts the Bot inside
 * the payload, in a place that depends on the channel:
 *   agents          payload.agents[] (the whole roster: names, descriptions, last message preview)
 *                   and payload.activeAgentId
 *   agent-upserted  payload.agent and payload.activeAgentId
 *   transcript      payload.agentId, or payload.activeAgentId on a `snapshot` (which carries a
 *                   Bot's entire transcript)
 *   automations, workflows, outline, ...  payload.agentId
 * A frame that names a Bot of another user is dropped (or, for the roster, narrowed). A frame on a
 * channel that carries Bot data but names no Bot, or on a channel this file does not know, goes
 * only to the primary user, who owns everything unattributed; it is never broadcast.
 */

// Carry one Bot's data; the Bot is payload.agentId (payload.activeAgentId on a transcript snapshot).
const BOT_CHANNELS = new Set([
  "transcript", "automations", "workflows", "outline", "todos", "reasoning", "voice-call-nudge",
]);

// Host-wide state every user of this Host shares in stage 1 (one Box, Host-level connectors).
const SHARED_CHANNELS = new Set([
  "box-disk-pressure", "forever-box", "mcp-servers", "mcp-auth", "host-settings", "messages-grants",
  "teach-recording", "tray", "cloud-agent-update",
]);

const REF_KEYS = new Set([
  "agentId", "requestingAgentId", "toAgentId", "fromAgentId", "memberAgentId", "sourceAgentId",
  "targetAgentId", "requesterAgentId",
]);
const REF_LIST_KEYS = new Set(["agentIds", "memberAgentIds", "pinnedAgentIds"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Bot ids a payload names anywhere, by key name. Depth-limited: payloads are shallow. */
function namedBots(value, depth = 0, found = []) {
  if (depth > 5 || value === null || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (const item of value) namedBots(item, depth + 1, found);
    return found;
  }
  for (const [key, item] of Object.entries(value)) {
    if (REF_KEYS.has(key) && typeof item === "string" && item) found.push(item);
    else if (REF_LIST_KEYS.has(key) && Array.isArray(item)) {
      for (const id of item) if (typeof id === "string" && id) found.push(id);
    } else if (key === "agent" && isRecord(item) && typeof item.id === "string" && item.id) {
      found.push(item.id);
      namedBots(item, depth + 1, found);
    } else namedBots(item, depth + 1, found);
  }
  return found;
}

function withoutForeignActiveBot(payload, canAccess) {
  const active = payload.activeAgentId;
  if (typeof active !== "string" || !active || canAccess(active)) return payload;
  return { ...payload, activeAgentId: "" };
}

function scopeHostSettings(payload, canAccess) {
  if (!isRecord(payload)) return payload;
  const scoped = { ...payload };
  if (Array.isArray(scoped.pinnedAgentIds)) scoped.pinnedAgentIds = scoped.pinnedAgentIds.filter((id) => canAccess(id));
  if (Array.isArray(scoped.sidebarSections)) {
    scoped.sidebarSections = scoped.sidebarSections.map((section) =>
      isRecord(section) && Array.isArray(section.agentIds)
        ? { ...section, agentIds: section.agentIds.filter((id) => canAccess(id)) }
        : section,
    );
  }
  return scoped;
}

/** The Host settings object as one user may read it: pinned and sectioned Bots of others removed. */
export function scopeHostSettingsForUser(settings, canAccess) {
  return scopeHostSettings(settings, canAccess);
}

/**
 * Returns the frame to deliver, or null to drop it. `canAccess(agentId)` answers for the
 * subscriber; `isPrimary` says whether the subscriber is the primary user.
 */
export function scopeEventFrame(frame, { canAccess, isPrimary }) {
  if (!isRecord(frame)) return frame;

  if (typeof frame.channel !== "string") {
    // Frames the gateway or an older core writes without a channel.
    let scoped = frame;
    if (Array.isArray(frame.agents)) {
      scoped = { ...frame, agents: frame.agents.filter((agent) => agent?.id && canAccess(agent.id)) };
    }
    const named =
      scoped.agentId ?? scoped.agent?.id ?? scoped.payload?.agentId ?? (scoped.type === "agent" ? scoped.id : null);
    if (typeof named === "string" && named && !canAccess(named)) return null;
    return scoped;
  }

  const { channel } = frame;
  const payload = frame.payload;

  if (channel === "agents") {
    if (!isRecord(payload)) return isPrimary ? frame : null;
    const agents = Array.isArray(payload.agents)
      ? payload.agents.filter((agent) => typeof agent?.id === "string" && canAccess(agent.id))
      : payload.agents;
    return { ...frame, payload: withoutForeignActiveBot({ ...payload, agents }, canAccess) };
  }

  if (channel === "agent-upserted") {
    const id = isRecord(payload) && isRecord(payload.agent) ? payload.agent.id : null;
    if (typeof id !== "string" || !id || !canAccess(id)) return null;
    return { ...frame, payload: withoutForeignActiveBot(payload, canAccess) };
  }

  if (BOT_CHANNELS.has(channel)) {
    if (!isRecord(payload)) return isPrimary ? frame : null;
    const owner = channel === "transcript" && payload.type === "snapshot" ? payload.activeAgentId : payload.agentId;
    if (typeof owner !== "string" || !owner) return isPrimary ? frame : null;
    return canAccess(owner) ? frame : null;
  }

  if (SHARED_CHANNELS.has(channel)) {
    if (channel === "host-settings") return { ...frame, payload: scopeHostSettings(payload, canAccess) };
    return namedBots(payload).every((id) => canAccess(id)) ? frame : null;
  }

  const named = namedBots(payload);
  if (named.length === 0) return isPrimary ? frame : null;
  return named.every((id) => canAccess(id)) ? frame : null;
}
