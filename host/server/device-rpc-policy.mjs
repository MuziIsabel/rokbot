/**
 * Who may call which Host RPC through a paired device (POST /api/<method>).
 *
 * The Host core has no notion of users: it answers any declared method for any Bot, and its
 * argument validation drops keys a method does not declare instead of refusing them. The gateway
 * is therefore the only place that can tell whose Bot a call names, and it must look at exactly
 * the keys the core will read. Guessing from key names is not enough: a call to an `id`-keyed
 * method that also carries the caller's own Bot under `agentId` used to pass the ownership check
 * on `agentId` while the core acted on `id`.
 *
 * Every method the core declares is listed here with the argument paths that name a Bot. A member
 * may call only listed methods; one missing from the table is refused for members rather than
 * forwarded, so a base-package upgrade that adds methods cannot widen what a member reaches.
 * Administrators keep the pass-through for unlisted methods (a single-user Host must not lose a
 * method because this table is behind), with the key-name heuristics as a floor.
 *
 * Source: GATEWAY_METHOD_DECLARATIONS of base package 7891cb0 (the `gateway` and
 * `gateway-host-only` edges) plus the overlay methods the reliability recipe adds. A path is a
 * dotted key list; a trailing `[]` on a segment means "each element of this array".
 */

// Every path must name a Bot the caller owns. A path that is absent from the call is skipped:
// the core refuses a missing required Bot id itself, and the few optional ones are either checked
// in a dedicated branch (attachments) or key the call by an unguessable entry / request id.
const AGENT_METHODS = {
  getAgentTranscript: ["id"],
  getAgentTranscriptPage: ["id"],
  openAgentWindowed: ["id"],
  getAgentTranscriptWindow: ["id"],
  openAgentTail: ["id"],
  getAgentTranscriptTail: ["id"],
  getAgentThread: ["id"],
  sendPrompt: ["agentId"],
  promptAcceptanceStatus: ["agentId"],
  respondToWidget: ["agentId"],
  resolveAutoReviewApproval: ["agentId"],
  resolveLocalToolPermission: ["agentId"],
  resolveConnectorGrant: ["agentId"],
  resolveVirtualCardApproval: ["agentId"],
  dismissWidget: ["agentId"],
  submitSecret: ["agentId"],
  storeSecret: ["agentId"],
  submitUserForm: ["agentId"],
  dismissUserForm: ["agentId"],
  sendDraft: ["agentId"],
  discardDraft: ["agentId"],
  reactToMessage: ["agentId"],
  voteFeedback: ["agentId"],
  getBotTemplateForSourceAgent: ["sourceAgentId"],
  searchConversation: ["agentId"],
  openAgent: ["id"],
  createAgentFromTemplate: ["agentId"],
  createGroup: ["memberAgentIds[]"],
  setGroupMembers: ["id", "memberAgentIds[]", "requesterAgentId"],
  updateAgent: ["id"],
  seedConversationName: ["id"],
  deleteAgents: ["ids[]"],
  duplicateAgent: ["id"],
  kickstartAgent: ["id"],
  interruptAgentRun: ["id"],
  startFreshConversation: ["id"],
  rollBackConversation: ["id"],
  confirmCloudAgentPublishProposal: ["agentId"],
  dismissCloudAgentPublishProposal: ["agentId"],
  setAgentUnread: ["id"],
  setAgentHiddenFromSidebar: ["id"],
  setAgentNotifyOnUpdates: ["id"],
  setAgentDraftingDisabled: ["id"],
  setAgentVoice: ["id"],
  setAgentAvatarBytes: ["id"],
  getAgentAvatar: ["id"],
  getAgentNotificationAvatar: ["id"],
  getAgentTodos: ["id"],
  getAgentWorkflows: ["id"],
  createAgentWorkflow: ["id"],
  updateAgentWorkflow: ["id"],
  deleteAgentWorkflow: ["id"],
  runAgentWorkflowNow: ["id"],
  importAgentWorkflowText: ["id"],
  importAgentWorkflowUrl: ["id"],
  getConversationOutline: ["id"],
  readMainAgentContext: ["id"],
  readVoiceCallSentMessages: ["id"],
  nudgeVoiceCall: ["id"],
  recordVoiceCall: ["record.agentId"],
  setVoiceCallPresence: ["id"],
  getVoiceCall: ["id"],
  readMcpAppResource: ["agentId"],
  callMcpAppTool: ["agentId"],
  getSubagents: ["id"],
  getAsyncTasks: ["id"],
  getAgentChannels: ["id"],
  connectChannel: ["id"],
  disconnectChannel: ["id"],
  refreshChannel: ["id"],
  getAgentAutomations: ["id"],
  getAgentTasks: ["agentId"],
  markAgentTaskDone: ["agentId"],
  markAgentTaskRead: ["agentId"],
  setAgentTaskPinned: ["agentId"],
  dismissAgentSuggestions: ["agentId"],
  getAutomationWebhookCredential: ["id"],
  runAutomationWebhook: ["id"],
  setAgentAutomationEnabled: ["id"],
  createAgentAutomation: ["id"],
  updateAgentAutomation: ["id"],
  deleteAgentAutomation: ["id"],
  runAgentAutomationNow: ["id"],
  rerunAutomationFromCard: ["id"],
  acceptAutomationSuggestion: ["id"],
  startTeachRecording: ["agentId"],
  stopTeachRecording: ["agentId"],
  confirmTeachLearningPrompt: ["agentId"],
  uploadAttachment: ["agentId"],
  uploadAttachmentChunk: ["agentId"],
  readAttachmentText: ["agentId"],
  readAttachmentChunk: ["agentId"],
  refreshMcp: ["completion.requestingAgentId"],
};

// Name no Bot. The ones whose reply lists Bots of every user (listAgents, listAllAutomations,
// countAgents, searchAgents, searchMedia, getHostSettings) are narrowed where they are answered.
const OPEN_METHODS = [
  "resolveMessagesGrants", "requestMessagesGrants", "awaitMessagesGrants", "cancelMessagesGrants",
  "requestWebAuthnCeremony", "listBotTemplates", "getBotTemplateVersion", "getBotTemplateExportPolicy",
  "listAgents", "countAgents", "searchAgents", "searchMedia", "createAgent", "getCloudAgentInfo",
  "getCloudAgentConversation", "stopCloudAgent", "getCloudAgentPublishProposals",
  "listCloudAgentPublishedApps", "updateCloudAgentPublishApp", "getCloudAgentAppSecrets",
  "unpublishCloudAgentPublishApp", "createCloudAgentAppsGateTicket", "getListenerIntegrations",
  "clearGeneratedRoomNameStamps", "previewVoice", "skillsCatalog", "syncPluginSkills",
  "getPluginSyncStatus", "getMcpState", "getMcpCatalog", "getEffectiveMcpPlugins", "getMcpPluginLogo",
  "listMcpServerTools", "transcribeAudio", "generateAgentAvatarImage", "getSkillPublishTargets",
  "hasRestorablePluginListingCopy", "resolveSkillPublishTargets", "getTrays", "dismissTray",
  "clearTrays", "listAllAutomations", "isGlobalSearchEnabled",
  "isEgressTunnelAvailable",
  "takeTeachLearningPrompts", "getTeachRecordingStatus", "readAttachmentImage", "getHostSettings",
  "listBoxMcpServers", "setWindowFocused", "getHostStatus",
];

// Host-level configuration, connectors, publishing, secrets held for the whole Host, updates.
const ADMIN_METHODS = {
  publishBotTemplate: [],
  deleteBotTemplate: [],
  setBotTemplateVisibility: [],
  getListenerConnectUrl: [],
  completeGithubConnect: [],
  installMcpEntry: [],
  updateMcpPluginInstall: [],
  removeMcpServer: [],
  uninstallMcpPlugin: [],
  authenticateMcpServer: ["shareWithBot.agentId"],
  renameMcpAccount: [],
  removeMcpAccount: [],
  setMcpCustomInstructions: [],
  toggleMcpToolDisabled: [],
  publishSkill: [],
  resyncPublishedSkill: [],
  unpublishSkill: [],
  unpublishPluginListing: [],
  packSkillForPublish: [],
  settleSkillPublish: [],
  prepareSkillUnpublish: [],
  preparePluginListingUnpublish: [],
  setBoxSecrets: [],
  getBoxSecretsStatus: [],
  carryBoxSecretsToBot: [],
  revealBoxCardSecrets: [],
  completeMcpOAuth: [],
  getForeverBoxStatus: [],
  ensureForeverBox: [],
  handBackForeverBox: [],
  updateForeverBox: [],
  updateHostNow: [],
};

// The core's host-internal edge and the reliability overlay. The Host's own processes call these
// with the internal token; no client does. The gateway forwards with that same token, so without
// this list a device could deliver a message into any Bot or wipe the shared Box store.
const HOST_ONLY_METHODS = {
  readVoiceCallAgentContext: ["id"],
  resolveCredentialBrowserTarget: ["agentId"],
  fillBrowserCredentialDirect: ["agentId"],
  awaitCredentialFollowUpStep: ["agentId"],
  fillBrowserPasswordStep: [],
  fillBrowserOneTimeCode: [],
  getOpenCredentialRequest: ["agentId"],
  deliverBrokeredCredentialSession: [],
  clearBrokeredCredentialSession: [],
  offerOnePasswordExtensionDownload: [],
  getBrokeredCredentialSessionNeed: [],
  takeBrokeredCredentialGrantWrites: [],
  settleBrokeredCredentialGrantWrites: [],
  createBrokeredCredentialAccessRequest: ["agentId"],
  awaitBrokeredCredentialAccessRequest: ["agentId"],
  nudgeBrokeredCredentialAccessRequest: [],
  fillBrokeredCredential: ["agentId"],
  acquireCredentialFillAgentHold: [],
  releaseCredentialFillAgentHold: [],
  resolveCredentialRequest: ["agentId"],
  appendConnectorCard: ["agentId"],
  deleteAgent: ["id"],
  autoUpdateBoxNow: [],
  snapshotBoxStoreNow: [],
  wipeTailnetProfile: [],
  getBoxStoreStatus: [],
  clearBoxStoreNow: [],
  setBoxMigrating: [],
  setHttpProxyName: [],
  getNavigationTelemetryIdentity: [],
  markAgentRequestStarted: [],
  markAgentRequestEnded: [],
  syncUserSecrets: [],
  awaitBoxSecretsApplied: [],
  prepareBoxForRecreate: [],
  resumeBoxAfterRecreate: [],
  deliverAgentMessage: ["toAgentId"],
  reconcileAgentIdentity: [],
  exportGrokBotWorkingState: ["agentId"],
  getPauseState: [],
  getHarnessMigrationWindow: [],
  listPromotableRooms: [],
  listSidebarSections: [],
  assignAgentToSidebarSection: ["agentId"],
  deliverRoomMemberTurnResult: ["memberAgentId"],
  runRoomMemberTurn: ["memberAgentId"],
  cancelRoomMemberTurn: [],
  localApplicationRpc: [],
  importLocalSharedBot: ["agentId"],
  importLocalMigrationBot: [],
  importLocalMigrationUserMemory: [],
};

// User-scoped settings: members may update only their own personal UI/sidebar keys; Host-level
// keys (autoReviewInstructions, localToolPermission, etc.) remain administrator-only.
export const USER_SCOPED_HOST_SETTINGS_KEYS = Object.freeze(new Set([
  "pinnedAgentIds",
  "sidebarSections",
  "userTimeZone",
  "userTimeZoneOverride",
]));

const USER_SCOPED_METHODS = {
  setHostSettings: ["pinnedAgentIds[]", "sidebarSections[].agentIds[]"],
};

const NO_PATHS = Object.freeze([]);
const TABLE = new Map();
for (const [method, paths] of Object.entries(AGENT_METHODS)) TABLE.set(method, { access: "agent", agentPaths: paths });
for (const method of OPEN_METHODS) TABLE.set(method, { access: "open", agentPaths: NO_PATHS });
for (const [method, paths] of Object.entries(USER_SCOPED_METHODS)) TABLE.set(method, { access: "user-scoped", agentPaths: paths });
for (const [method, paths] of Object.entries(ADMIN_METHODS)) TABLE.set(method, { access: "admin", agentPaths: paths });
for (const [method, paths] of Object.entries(HOST_ONLY_METHODS)) TABLE.set(method, { access: "host-only", agentPaths: paths });

const UNKNOWN = Object.freeze({ access: "unknown", agentPaths: NO_PATHS });

/** access: "agent" | "open" | "user-scoped" | "admin" | "host-only" | "unknown". */
export function deviceRpcPolicy(method) {
  return TABLE.get(method) ?? UNKNOWN;
}

export function listedDeviceRpcMethods() {
  return [...TABLE.keys()];
}

function collect(value, segments, index, found) {
  // An empty id is left to the core, whose Bot-id validation refuses it; it never means "the
  // active Bot", so skipping it here cannot widen the call.
  if (value === null || value === undefined || value === "") return;
  if (index === segments.length) {
    found.push(value);
    return;
  }
  if (typeof value !== "object" || Array.isArray(value)) return;
  const segment = segments[index];
  const each = segment.endsWith("[]");
  const key = each ? segment.slice(0, -2) : segment;
  if (!Object.hasOwn(value, key)) return;
  const next = value[key];
  if (next === null || next === undefined) return;
  if (!each) return collect(next, segments, index + 1, found);
  if (!Array.isArray(next)) {
    // Not the declared shape. Hand it to the caller's validation rather than skipping it.
    found.push(next);
    return;
  }
  for (const item of next) {
    if (index + 1 === segments.length && item !== "") found.push(item);
    else collect(item, segments, index + 1, found);
  }
}

/** Every value found at the given paths, whatever its type; the caller validates and authorizes. */
export function agentRefsIn(input, paths) {
  const found = [];
  for (const path of paths) collect(input, path.split("."), 0, found);
  return found;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_METHOD_NAME_RE =
  /(?:Agent|Group|Transcript|Prompt|Automation|Routine|Session|Run|Chat|Memory|Conversation|Message|Turn)/;
const LEGACY_SCALAR_KEYS = [
  "agentId", "sourceAgentId", "targetAgentId", "toAgentId", "memberAgentId", "requesterAgentId",
];
const LEGACY_ARRAY_KEYS = ["agentIds", "memberIds", "memberAgentIds"];

/**
 * Bot references in a call to a method this table does not list, by key name. Only an
 * administrator's device reaches this; `id` is read whether or not `agentId` is also present.
 */
export function agentRefsByKeyName(method, input) {
  const found = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return found;
  for (const key of LEGACY_SCALAR_KEYS) {
    if (typeof input[key] === "string" && input[key]) found.push(input[key]);
  }
  for (const key of LEGACY_ARRAY_KEYS) {
    if (Array.isArray(input[key])) found.push(...input[key]);
  }
  const namesBots = AGENT_METHOD_NAME_RE.test(method);
  if (Array.isArray(input.ids) && (namesBots || input.ids.some((id) => typeof id === "string" && UUID_RE.test(id)))) {
    found.push(...input.ids);
  }
  if (typeof input.id === "string" && input.id && (namesBots || UUID_RE.test(input.id))) found.push(input.id);
  return found;
}

/** Methods that read a file by its path on the Host; the Bot is named by the path itself. */
export const attachmentPathMethods = new Set(["readAttachmentImage", "readAttachmentText", "readAttachmentChunk"]);

/**
 * Bot ids named by `agents/<id>/` segments of an attachment path (a plain path or a file: URL).
 * Returns null for a path that cannot be read safely: not a string, undecodable, or one that
 * climbs with `..`, which could name one Bot's folder and resolve into another's.
 */
export function agentIdsInAttachmentPath(value) {
  if (typeof value !== "string" || value.includes("\0")) return null;
  let text = value;
  if (/^file:/i.test(text)) {
    try {
      text = decodeURIComponent(new URL(text).pathname);
    } catch {
      return null;
    }
  }
  const segments = text.split(/[\\/]+/);
  if (segments.includes("..")) return null;
  const found = [];
  for (let index = 0; index + 1 < segments.length; index += 1) {
    if (segments[index] === "agents" && segments[index + 1]) found.push(segments[index + 1]);
  }
  return found;
}
