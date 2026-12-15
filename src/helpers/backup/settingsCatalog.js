// Which settings a backup carries. Every localStorage key and every .env key is one of:
//   portable  - backed up and restored
//   device    - belongs to this computer (displays, microphones, GPUs, paths, window sizes)
//   session   - sign-in, sync and cache state that must never travel (a sync cursor restored
//               beside an older database would skip changes; tokens and caches go stale)
//   secret    - credentials; they travel only in the passphrase-locked keys bundle
// The lists are an allowlist: a key that isn't classified is left out of a backup and named in
// its result, so a new setting can't slip into backups (or out of them) unnoticed. Add every new
// key here; test/helpers/backup/settingsCatalog.test.js scans the source for keys it can find.

const PORTABLE = new Set([
  "activationMode",
  "agentName",
  "agentProvider",
  "agentSystemPrompt",
  "aiCTADismissed",
  "allowLocalFallback",
  "allowOpenAIFallback",
  "askBarActionId",
  "assemblyAiStreaming",
  "audioCuesEnabled",
  "audioRetentionDays",
  "autoGenerateNoteTitle",
  "autoLearnMode",
  "autoPasteEnabled",
  "autoUpdatesEnabled",
  "azureApiVersion",
  "azureDeploymentName",
  "azureEndpoint",
  "azureSpeechEndpoint",
  "bedrockAuthMode",
  "bedrockProfile",
  "bedrockRegion",
  "chatAgentCloudBaseUrl",
  "chatAgentCloudMode",
  "chatAgentDisableThinking",
  "chatAgentMode",
  "chatAgentModel",
  "chatAgentProvider",
  "chatAgentReasoningEffort",
  "chatAgentRemoteUrl",
  "chineseScriptPreference",
  "cleanupCloudBaseUrl",
  "cleanupCloudMode",
  "cleanupDictionaryGrouping",
  "cleanupDictionaryWords",
  "cleanupDisableThinking",
  "cleanupMode",
  "cleanupModel",
  "cleanupProvider",
  "cleanupReasoningEffort",
  "cleanupRemoteUrl",
  "cloudAgentMode",
  "cloudBackupEnabled",
  "cloudReasoningMode",
  "cloudTranscriptionBaseUrl",
  "cloudTranscriptionMode",
  "cloudTranscriptionModel",
  "cloudTranscriptionProvider",
  "cohereModel",
  "containerOverviewIntroVersion",
  "cortiEnvironment",
  "cortiTenant",
  "customConnection",
  "customDictionary",
  "customUnifiedPrompt",
  "dataRetentionEnabled",
  "defaultSummaryTemplateId",
  "dictationAgentCloudBaseUrl",
  "dictationAgentCloudMode",
  "dictationAgentDisableThinking",
  "dictationAgentMode",
  "dictationAgentModel",
  "dictationAgentProvider",
  "dictationAgentReasoningEffort",
  "dictationAgentRemoteUrl",
  "dictationAgentVisionCloudBaseUrl",
  "dictationAgentVisionCloudMode",
  "dictationAgentVisionDisableThinking",
  "dictationAgentVisionModel",
  "dictationAgentVisionProvider",
  "dictationAgentVisionReasoningEffort",
  "dictationKey",
  "dictationSileroEnabled",
  "dictationStyles",
  "dictionaryAddTarget",
  "dictionaryHintOrder",
  "dictionarySort",
  "emailDraftTarget",
  "enterpriseSetupMode",
  "enterpriseTranscriptionSetupMode",
  "fallbackWhisperModel",
  "floatingIconAutoHide",
  "gcalPrimaryOnly",
  "historyView.backOnResume",
  "historyView.playbackRate",
  "insightsSyncEnabled",
  "keepLocalModelLoaded",
  "keepTranscriptionInClipboard",
  "localTranscriptionProvider",
  "mcalPrimaryOnly",
  "meetingAecEnabled",
  "meetingCloudTranscriptionBaseUrl",
  "meetingCloudTranscriptionMode",
  "meetingCloudTranscriptionModel",
  "meetingCloudTranscriptionProvider",
  "meetingCohereModel",
  "meetingHotkeyLayoutMode",
  "meetingKey",
  "meetingLocalTranscriptionProvider",
  "meetingParakeetModel",
  "meetingProcessDetection",
  "meetingRemoteTranscriptionType",
  "meetingRemoteTranscriptionUrl",
  "meetingSileroEnabled",
  "meetingTranscriptionMode",
  "meetingUseLocalWhisper",
  "meetingWhisperModel",
  "micWarmHoldSeconds",
  "microphoneSelectionMode",
  "noteFilesEnabled",
  "noteFormattingCloudBaseUrl",
  "noteFormattingCloudMode",
  "noteFormattingDisableThinking",
  "noteFormattingMode",
  "noteFormattingModel",
  "noteFormattingProvider",
  "noteFormattingReasoningEffort",
  "noteFormattingRemoteUrl",
  "noteRecordingSileroEnabled",
  "notesOnboardingComplete",
  "notesStructureIntroVersion",
  "notificationDuration",
  "notificationsEnabled",
  "notifyCalendarReminders",
  "notifyMeetingDetection",
  "onboardingCompleted",
  "onboardingUseCaseNote",
  "onboardingUseCases",
  "openAiEndpointPreference",
  "panelStartPosition",
  "parakeetModel",
  "pastePermissionNoticeDismissed",
  "pauseMediaOnDictation",
  "preferBuiltInMic",
  "preferredLanguage",
  "promptTestSet.hiddenStarters",
  "quietEmptyDictationSeconds",
  "realtimeProBannerDismissed",
  "reasoningModelByProvider",
  "reasoningProvider",
  "recentEmoji",
  "recordingAssistantColor",
  "recordingColorByMode",
  "recordingEdgeStrip",
  "recordingEdgeStripDisplays",
  "recordingIndicatorColor",
  "recordingIndicatorStyle",
  "recordingQuality",
  "recordingReminderMinutes",
  "recordingShowElapsed",
  "recordingTranslationColor",
  "recordingTrayIndicator",
  "remoteReasoningType",
  "remoteTranscriptionModel",
  "remoteTranscriptionType",
  "remoteTranscriptionUrl",
  "retiredSpeechModelsKeptNoticed",
  "reviewKey",
  "saveDiscardedTranscriptions",
  "showTranscriptionPreview",
  "snippets",
  "speakerDiarizationEnabled",
  "spokenLanguages",
  "startMinimized",
  "telemetryEnabled",
  "theme",
  "toneStyleBannerDismissed",
  "toneStyleEnabled",
  "toneStyleSetupPrompted",
  "toneStyles",
  "transcriptRetentionDays",
  "transcriptionMode",
  "transcriptionModelByProvider",
  "translationCloudBaseUrl",
  "translationCloudMode",
  "translationDisableThinking",
  "translationKey",
  "translationMode",
  "translationModel",
  "translationProvider",
  "translationReasoningEffort",
  "translationRemoteUrl",
  "translationSourceLanguage",
  "translationTargetLanguage",
  "translationTargets",
  "uiLanguage",
  "upgradeProDismissed",
  "uploadCloudTranscriptionBaseUrl",
  "uploadCloudTranscriptionMode",
  "uploadCloudTranscriptionModel",
  "uploadCloudTranscriptionProvider",
  "uploadCohereModel",
  "uploadDiarizationEnabled",
  "uploadDiarizationNumSpeakers",
  "uploadLocalTranscriptionProvider",
  "uploadParakeetModel",
  "uploadRemoteTranscriptionModel",
  "uploadRemoteTranscriptionUrl",
  "uploadTranscriptionMode",
  "uploadUseLocalWhisper",
  "uploadWhisperModel",
  "useCleanupModel",
  "useDictationAgent",
  "useDictationAgentVisionModel",
  "useDictationTranslation",
  "useLocalWhisper",
  "vertexAuthMode",
  "vertexLocation",
  "vertexProject",
  "voiceAgentKey",
  "voiceAgentScreenContext",
  "whisperModel",
  "whisperVadMaxSpeechDurationS",
  "whisperVadMinSilenceDurationMs",
  "whisperVadMinSpeechDurationMs",
  "whisperVadSamplesOverlap",
  "whisperVadSpeechPadMs",
  "whisperVadThreshold",
]);

// One-time migration markers and the legacy names they migrate from (settingsStore.ts). They
// describe the shape of the settings beside them, so they travel with them: restoring migrated
// settings without their markers would run the migrations again over them (migrateProviderSettings
// rewrites transcriptionMode, for one).
const MIGRATION = new Set([
  "agentInferenceMode",
  "agentModel",
  "autoLearnCorrections",
  "cloudReasoningBaseUrl",
  "meetingCloudReasoningBaseUrl",
  "meetingCloudReasoningMode",
  "meetingFollowsReasoning",
  "meetingFollowsTranscription",
  "meetingReasoningMode",
  "meetingReasoningModel",
  "meetingReasoningProvider",
  "meetingRemoteReasoningType",
  "meetingRemoteReasoningUrl",
  "reasoningMode",
  "reasoningModel",
  "remoteAgentUrl",
  "remoteReasoningUrl",
  "uploadSelfHostedMigrated",
  "uploadTranscriptionMigrated",
  "useReasoningModel",
]);

// Migration markers ("_providerSettingsMigrated", "_retiredGroqModelsMigrated2", ...), prompt
// libraries and their cached active prompts (config/prompts/library.ts).
const PORTABLE_PREFIXES = ["_", "promptLibrary.", "customPrompt."];

const DEVICE = new Set([
  "accessibilityPermissionGranted",
  "accessibilitySkipped",
  "appleCalendarConnected",
  "floatingIconDisplay",
  "floatingIconDisplayLabel",
  "gpuBannerDismissedUnified",
  "historyView.listChoice",
  "historyView.split",
  "llamaVulkanBannerDismissed",
  "micPermissionGranted",
  "noteChatWidth",
  "noteFilesPath",
  "notesSidebarWidth",
  "notesTree.expanded",
  "selectedMicDeviceId",
  "selectedMicDeviceLabel",
  "semanticReindexVersion",
  "settings.navOpenParents",
  "settings.workspacePeopleTab",
  "settings.workspaceTab",
  "sidebarCollapsed",
]);

const SESSION = new Set([
  "activeWorkspaceId",
  "authenticationSkipped",
  "copilotModels",
  "dictionarySharedAtBackfill",
  "folderUpdate404Counts",
  "gcalAccounts",
  "isSignedIn",
  "localSetupPending",
  "mcalAccounts",
  "noteUpdate404Counts",
  "onboardingCurrentStep",
  "onboardingSessionV2",
  "pendingLocalGraphicsPackFailures",
  "pendingLocalModelSelectionsV1",
  "purgedSpaceIds",
  "purgedTeamIds",
  "retiredModelSwitchesQueue",
  "sharedDictionaryAccess",
  "sharedDictionaryCapability",
  "sharedDictionaryHints",
  "sharedDictionaryPendingArrival",
  "signInPromptedAt",
  "skipAuth",
  // Set by a restore that replaced History: no sync until Undo (backup/restorePlan.js).
  "restoreSyncHold",
  "teamSpacesCapability",
  "tinfoilModels",
  "workspaceListCache",
  "workspacePersonalSelected",
]);

const SESSION_PREFIXES = [
  "openwhispr:", // account scope, offline profile, last sign-in
  "noteFeedReplay.",
  "lastSyncedAt",
  "syncCursors.",
  "teamOnlyPass.",
  "teamSpacesCapability.",
  "noteConflicts.",
  "auth.",
  "workspaces.",
  "orphanedChatCreates",
];

// Anything that names a credential, whatever else it matches.
const SECRET_PATTERN = /api[-_]?key|secret|token|password|clientid/i;

// .env (environment.js PERSISTED_KEYS, minus SECRET_KEYS which the caller passes separately).
const ENV_PORTABLE = new Set([
  "ACTIVATION_MODE",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_ENDPOINT",
  "BEDROCK_PROFILE",
  "BEDROCK_REGION",
  "CLEANUP_PROVIDER",
  "DICTATION_AGENT_PROVIDER",
  "DICTATION_KEY",
  "DICTATION_LANGUAGE",
  "DICTATION_STYLE_KEYS",
  "FLOATING_ICON_AUTO_HIDE",
  "LOCAL_CLEANUP_MODEL",
  "LOCAL_DICTATION_AGENT_MODEL",
  "LOCAL_TRANSCRIPTION_PROVIDER",
  "LOCAL_WHISPER_MODEL",
  "MEETING_KEY",
  "OPENWHISPR_CLOUD_DISABLED",
  "OPENWHISPR_LOG_LEVEL",
  "OPENWHISPR_LOG_RETENTION_DAYS",
  "OPENWHISPR_LOG_TEXT",
  "OPENWHISPR_MODEL_REGISTRY_MODE",
  "PANEL_START_POSITION",
  "PARAKEET_MODEL",
  "REVIEW_KEY",
  "START_MINIMIZED",
  "TRANSLATION_KEY",
  "UI_LANGUAGE",
  "VERTEX_LOCATION",
  "VERTEX_PROJECT",
  "VOICE_AGENT_KEY",
]);

const ENV_DEVICE = new Set([
  "FLOATING_ICON_DISPLAY",
  "FLOATING_ICON_DISPLAY_LABEL",
  "INTELLIGENCE_GPU_UUID",
  "LLAMA_GPU_BACKEND",
  "LLAMA_VULKAN_ENABLED",
  "TRANSCRIPTION_GPU_UUID",
  "WHISPER_CUDA_ENABLED",
  "WHISPER_GPU_FAILED",
  "WHISPER_GPU_FAILED_REASON_CUDA",
  "WHISPER_GPU_FAILED_REASON_VULKAN",
  "WHISPER_THREADS",
  "WHISPER_VULKAN_DEVICE",
  "WHISPER_VULKAN_ENABLED",
]);
const ENV_DEVICE_PREFIXES = ["BACKUP_"];

// Travels with the Copilot token in the keys bundle, never alone.
const ENV_WITH_KEYS = new Set(["GITHUB_COPILOT_LOGIN"]);

function classifyLocalStorageKey(key) {
  if (typeof key !== "string" || key.length === 0) return "unknown";
  if (SECRET_PATTERN.test(key)) return "secret";
  if (SESSION.has(key) || SESSION_PREFIXES.some((p) => key.startsWith(p))) return "session";
  if (DEVICE.has(key)) return "device";
  if (PORTABLE.has(key) || MIGRATION.has(key) || PORTABLE_PREFIXES.some((p) => key.startsWith(p)))
    return "portable";
  return "unknown";
}

function classifyEnvKey(key, secretKeys = []) {
  if (secretKeys.includes(key) || SECRET_PATTERN.test(key)) return "secret";
  if (ENV_WITH_KEYS.has(key)) return "keys";
  if (ENV_DEVICE.has(key) || ENV_DEVICE_PREFIXES.some((p) => key.startsWith(p))) return "device";
  if (ENV_PORTABLE.has(key)) return "portable";
  return "unknown";
}

/**
 * The portable part of a profile's settings. `localStorage` and `env` are plain string maps.
 * Returns what to back up plus counts of what was left out, and the names of unclassified keys
 * (names only, never values) so the result can say which settings weren't recognized.
 */
function pickPortableSettings({ localStorage = {}, env = {}, secretKeys = [] } = {}) {
  const out = { localStorage: {}, env: {} };
  const excluded = { device: 0, session: 0, secret: 0, keys: 0, unknown: 0 };
  const unknown = [];
  for (const [key, value] of Object.entries(localStorage)) {
    if (typeof value !== "string") continue;
    const cls = classifyLocalStorageKey(key);
    if (cls === "portable") out.localStorage[key] = value;
    else {
      excluded[cls] += 1;
      if (cls === "unknown") unknown.push(`localStorage:${key}`);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const cls = classifyEnvKey(key, secretKeys);
    if (cls === "portable") out.env[key] = value;
    else {
      excluded[cls] += 1;
      if (cls === "unknown") unknown.push(`env:${key}`);
    }
  }
  unknown.sort();
  return { settings: out, excluded, unknown };
}

/** The localStorage keys the reader window should return: portable ones only. */
function isPortableLocalStorageKey(key) {
  return classifyLocalStorageKey(key) === "portable";
}

module.exports = {
  classifyLocalStorageKey,
  classifyEnvKey,
  pickPortableSettings,
  isPortableLocalStorageKey,
  PORTABLE_PREFIXES,
  _lists: { PORTABLE, MIGRATION, DEVICE, SESSION, ENV_PORTABLE, ENV_DEVICE, ENV_WITH_KEYS },
};
