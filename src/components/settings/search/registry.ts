import type {
  SearchLlmScope,
  SettingAvailability,
  SettingDescriptor,
  SettingsLocation,
  SettingsSearchContext,
  SettingsSearchToggles,
  SettingsSearchValueKey,
} from "./types";
import { SETTINGS_PAGES, type SettingsPageId } from "../settingsPages";
import {
  CONNECTION_PROVIDERS,
  connectionAnchor,
  type ConnectionProviderId,
} from "../connectionProviders";
import type { Platform } from "../../../utils/platform";

/**
 * Settings search: one descriptor per setting row or block, plus the Settings
 * pages and two app pages outside Settings. Each setting row carries a
 * matching `data-setting-id` in the markup (test/components/settingsSearchRegistry
 * fails otherwise). Locations are data (a page, see settingsPages.ts), so
 * moving a setting only moves its entry.
 */

type Rule = (ctx: SettingsSearchContext) => SettingAvailability;

const R = {
  hiddenWhileOff: "settingsSearch.reasons.hiddenWhileOff",
  requiresSetting: "settingsSearch.reasons.requiresSetting",
  signIn: "settingsSearch.reasons.signIn",
  managedByOrg: "common.managedByOrg",
  macOnly: "settingsSearch.reasons.macOnly",
  waylandOnly: "settingsSearch.reasons.waylandOnly",
  multiGpu: "settingsSearch.reasons.multiGpu",
  autoLanguageOnly: "settingsSearch.reasons.autoLanguageOnly",
  localWhisperOnly: "settingsSearch.reasons.localWhisperOnly",
  localModelOnly: "settingsSearch.reasons.localModelOnly",
  streamingOnly: "settingsSearch.reasons.streamingOnly",
  managerOnly: "settingsSearch.reasons.managerOnly",
  workspaceOnly: "settingsSearch.reasons.workspaceOnly",
} as const;

/** Reason keys a descriptor may return, for the locale check. */
export const SETTINGS_SEARCH_REASON_KEYS: readonly string[] = Object.values(R);

const all =
  (...rules: Rule[]): Rule =>
  (ctx) => {
    for (const rule of rules) {
      const result = rule(ctx);
      if (result !== true) return result;
    }
    return true;
  };

const cloudOn: Rule = (ctx) =>
  ctx.cloudDisabled ? { reason: R.hiddenWhileOff, prerequisite: "privacy.cloud" } : true;
const signedIn: Rule = all(cloudOn, (ctx) =>
  ctx.isSignedIn ? true : { reason: R.signIn, prerequisite: "account.signIn" }
);
// A workspace's own pages show once one is chosen (General offers choosing or creating one).
const workspaceChosen: Rule = all(signedIn, (ctx) =>
  ctx.hasWorkspace ? true : { reason: R.workspaceOnly, prerequisite: "workspace.general" }
);
const workspaceManager: Rule = all(workspaceChosen, (ctx) =>
  ctx.canManageWorkspace ? true : { reason: R.managerOnly }
);
const agentAllowed: Rule = (ctx) => (ctx.agentAllowed ? true : { reason: R.managedByOrg });
const requires =
  (flag: keyof SettingsSearchToggles, prerequisite: string, reason: string = R.requiresSetting) =>
  (ctx: SettingsSearchContext): SettingAvailability =>
    ctx.on[flag] ? true : { reason, prerequisite };
const onPlatform =
  (platform: Platform, reason: string): Rule =>
  (ctx) =>
    ctx.platform === platform ? true : { reason };
const localModel =
  (scope: SearchLlmScope, prerequisite: string): Rule =>
  (ctx) =>
    ctx.localLlm[scope] ? true : { reason: R.localModelOnly, prerequisite };
const multiGpu: Rule = (ctx) => ((ctx.gpuCount ?? 0) >= 2 ? true : { reason: R.multiGpu });

// Builders keep the list readable: `row` is a setting anchored at its own id.
const at = (page: SettingsPageId, subTab?: string): SettingsLocation =>
  subTab ? { page, subTab } : { page };

type RowOptions = Omit<SettingDescriptor, "id" | "kind" | "location" | "titleKey">;
type PageOptions = Omit<RowOptions, "anchor" | "fallbackAnchor" | "reveal" | "value">;

function row(
  id: string,
  location: SettingsLocation,
  titleKey: string,
  options: RowOptions = {}
): SettingDescriptor {
  return { id, kind: "setting", location, titleKey, anchor: id, ...options };
}

/** A Settings page, titled and described as the nav shows it. */
function page(id: string, pageId: SettingsPageId, options: PageOptions = {}): SettingDescriptor {
  const { titleKey, descriptionKey } = SETTINGS_PAGES[pageId];
  return { id, kind: "page", location: at(pageId), titleKey, descriptionKey, ...options };
}

/** A nav parent (Dictation, Notes & Uploads, App & Controls): opens its first page. */
function parent(
  id: string,
  titleKey: string,
  firstPage: SettingsPageId,
  options: PageOptions = {}
): SettingDescriptor {
  return { id, kind: "page", location: at(firstPage), titleKey, ...options };
}

/** The model editor of an LLM scope and the two toggles under it (derived anchors). */
function llmEditor(
  base: string,
  location: SettingsLocation,
  scope: SearchLlmScope,
  titleKey: string,
  available: Rule,
  aliases: readonly string[]
): SettingDescriptor[] {
  return [
    row(base, location, titleKey, {
      descriptionKey: "settingsSearch.descriptions.model",
      value: `llm.${scope}` as SettingsSearchValueKey,
      aliases: [
        "model",
        "llm",
        "ai model",
        "language model",
        "provider",
        "api key",
        "byok",
        "openai",
        "anthropic",
        "claude",
        "gemini",
        "groq",
        "openrouter",
        "copilot",
        "local model",
        "llama",
        "qwen",
        "ollama",
        "lm studio",
        "self-hosted",
        "enterprise",
        "bedrock",
        "azure",
        "vertex",
        ...aliases,
      ],
      available,
    }),
    row(`${base}.thinking`, location, "reasoning.disableThinking.label", {
      descriptionKey: "reasoning.disableThinking.help",
      anchor: `${base}.thinking`,
      fallbackAnchor: base,
      aliases: ["thinking", "reasoning", "think tokens", "chain of thought"],
      available,
    }),
    // Shown for a provider and model with selectable efforts (#2694), which the context can't see.
    row(`${base}.reasoningEffort`, location, "reasoning.effort.title", {
      descriptionKey: "reasoning.effort.description",
      anchor: `${base}.reasoningEffort`,
      fallbackAnchor: base,
      aliases: ["reasoning effort", "effort", "thinking level", "reasoning level", "low", "high"],
      available,
    }),
    row(`${base}.keepLoaded`, location, "reasoning.keepModelLoaded.label", {
      descriptionKey: "reasoning.keepModelLoaded.help",
      anchor: `${base}.keepLoaded`,
      fallbackAnchor: base,
      aliases: ["cold start", "memory", "unload", "warm"],
      available: all(available, localModel(scope, base)),
    }),
  ];
}

const OVERVIEW = at("overview");
const RECOGNITION = at("recognition");
const CLEANUP = at("cleanup");
const TONE_STYLE = at("toneStyle");
const STYLES = at("styles");
const OUTPUT = at("output");
const ASSISTANT = at("assistant");
const TRANSLATION = at("translation");
const CHAT = at("chat");
const LIVE_RECORDING = at("liveRecording");
const FILE_TRANSCRIPTION = at("fileTranscription");
const NOTE_FORMATTING = at("noteFormatting");
const APPEARANCE = at("appearance");
const AUDIO = at("audio");
const NOTIFICATIONS = at("notifications");
const FLOATING = at("floatingIcon");
const STARTUP = at("startup");
const NOTE_FILES = at("noteFiles");
const HOTKEYS = at("hotkeys");
const PRIVACY = at("privacyData");
const STORAGE = at("storage");
const BACKUPS = at("backups");
const PROCESSES = at("processes");
const SYSTEM = at("system");
const CONNECTIONS = at("connections");

// Brand and product names people search a provider's key by.
const PROVIDER_ALIASES: Record<ConnectionProviderId, readonly string[]> = {
  openai: ["openai api key", "gpt", "chatgpt", "whisper api"],
  anthropic: ["anthropic key", "claude", "claude key"],
  gemini: ["gemini key", "google", "google ai studio"],
  groq: ["groq key", "groq"],
  openrouter: ["openrouter key", "openrouter"],
  mistral: ["mistral key", "voxtral"],
  tinfoil: ["tinfoil key", "tinfoil"],
  corti: ["corti key", "client id", "client secret"],
  xai: ["xai key", "grok"],
  deepgram: ["deepgram key", "deepgram"],
  assemblyai: ["assemblyai key", "assembly ai"],
  "azure-speech": [
    "azure speech key",
    "azure",
    "azure speech",
    "speech resource",
    "mai",
    "mai-transcribe",
    "microsoft",
    "cognitive services",
    "endpoint",
    "foundry",
    "azure ai foundry",
    "services.ai",
    "services.ai.azure.com",
  ],
};

const FLOATING_ICON = "settingsPage.general.floatingIcon.title";
const VAD_GROUP = "settingsPage.transcription.vad.title";
const assistantOn = all(agentAllowed, requires("assistant", "assistant.enabled"));
const screenContextOn = all(
  assistantOn,
  (ctx) => (ctx.screenContextAllowed ? true : { reason: R.managedByOrg }),
  requires("screenContext", "assistant.screenContext")
);
const translationOn = requires("translation", "translation.enabled");
const cleanupOn = requires("cleanup", "dictation.cleanup.enabled");
const vadAvailable = requires("localWhisper", "dictation.stt.engine", R.localWhisperOnly);

const VAD_FIELDS = [
  ["threshold", ["threshold", "sensitivity"]],
  ["minSpeechDurationMs", ["min speech", "minimum speech"]],
  ["minSilenceDurationMs", ["min silence", "minimum silence", "pause"]],
  ["maxSpeechDurationS", ["max speech", "maximum speech"]],
  ["speechPadMs", ["speech pad", "padding"]],
  ["samplesOverlap", ["overlap", "samples overlap"]],
] as const;

export const SETTINGS_SEARCH_DESCRIPTORS: readonly SettingDescriptor[] = [
  // ── Account ──────────────────────────────────────────────────────────────
  page("page.account", "account", {
    aliases: ["account", "profile", "sign in", "login", "email"],
    available: cloudOn,
  }),
  row("account.name", at("account"), "settingsPage.account.profile.name.label", {
    fallbackAnchor: "account",
    aliases: ["display name", "profile", "username"],
    available: signedIn,
  }),
  row("account.password", at("account"), "settingsPage.account.profile.password.label", {
    descriptionKey: "settingsPage.account.profile.password.description",
    fallbackAnchor: "account",
    aliases: ["change password", "credentials"],
    available: signedIn,
  }),
  row("account.signOut", at("account"), "settingsPage.account.signOut.signOut", {
    fallbackAnchor: "account",
    aliases: ["log out", "logout", "sign out"],
    available: signedIn,
  }),
  row("account.delete", at("account"), "settingsPage.account.deleteAccount.label", {
    descriptionKey: "settingsPage.account.deleteAccount.labelDescription",
    fallbackAnchor: "account",
    aliases: ["remove account", "close account", "gdpr"],
    available: signedIn,
  }),
  row("account.signIn", at("account"), "settingsPage.account.trialCta.button", {
    descriptionKey: "settingsPage.account.trialCta.description",
    fallbackAnchor: "account",
    aliases: ["sign in", "log in", "login", "create account", "sign up", "trial"],
    available: (ctx) => (ctx.isSignedIn ? null : cloudOn(ctx)),
  }),

  // ── Plans & Billing ──────────────────────────────────────────────────────
  page("page.plansBilling", "plansBilling", {
    aliases: ["billing", "subscription", "plan", "invoice", "payment"],
    available: cloudOn,
  }),
  row("plans.personal", at("plansBilling"), "settingsPage.unifiedBilling.personalPlanTitle", {
    fallbackAnchor: "plansBilling",
    aliases: ["my plan", "usage", "words", "subscription", "billing portal", "invoice"],
    available: signedIn,
  }),
  row("plans.pricing", at("plansBilling"), "settingsPage.account.pricing.title", {
    fallbackAnchor: "plansBilling",
    aliases: ["upgrade", "pro", "business", "enterprise", "pricing", "price", "trial"],
    available: cloudOn,
  }),

  // ── Workspace (General, People, Teamspaces, Developer; upstream #2959) ───
  parent("page.workspace", "settingsModal.groups.workspace", "workspaceGeneral", {
    descriptionKey: "settingsPage.workspace.description",
    aliases: ["workspace", "team", "organization", "org", "company"],
    available: signedIn,
  }),
  page("page.workspaceGeneral", "workspaceGeneral", {
    aliases: ["workspace settings", "workspace general"],
    available: signedIn,
  }),
  row("workspace.general", at("workspaceGeneral"), "settingsPage.workspace.general.nameLabel", {
    descriptionKey: "settingsPage.workspace.general.subtitleView",
    aliases: [
      "workspace name",
      "rename workspace",
      "workspace icon",
      "role",
      "switch workspace",
      "choose workspace",
      "create workspace",
      "personal",
    ],
    available: signedIn,
  }),
  row("workspace.owner", at("workspaceGeneral"), "settingsPage.workspace.general.ownerTitle", {
    descriptionKey: "settingsPage.workspace.general.ownerDescription",
    anchor: "workspace.general",
    aliases: ["transfer ownership", "owner", "new owner"],
    available: workspaceChosen,
  }),
  row("workspace.leave", at("workspaceGeneral"), "settingsPage.workspace.general.leaveTitle", {
    descriptionKey: "settingsPage.workspace.general.leaveDescription",
    anchor: "workspace.general",
    aliases: ["leave workspace", "quit workspace"],
    available: workspaceChosen,
  }),
  row("workspace.delete", at("workspaceGeneral"), "settingsPage.workspace.general.dangerTitle", {
    descriptionKey: "settingsPage.workspace.general.dangerDescription",
    anchor: "workspace.general",
    aliases: ["delete workspace", "remove workspace"],
    available: workspaceChosen,
  }),
  page("page.workspacePeople", "workspacePeople", {
    aliases: ["people", "members", "teammates"],
    available: workspaceChosen,
  }),
  // People's tabs land on the page with their tab chosen (WorkspacePeopleSection's list).
  ...(["members", "invitations", "guests", "teams"] as const).map((tab) =>
    row(`workspace.${tab}`, at("workspacePeople", tab), `settingsPage.workspace.tab.${tab}`, {
      anchor: "workspace.people",
      aliases:
        tab === "members"
          ? ["invite", "teammates", "users", "people", "seats", "roles", "remove member"]
          : tab === "invitations"
            ? ["invites", "pending", "resend invite", "cancel invite"]
            : tab === "guests"
              ? ["guests", "shared notes", "external", "outside collaborators"]
              : ["teams", "groups", "create team"],
      available:
        tab === "invitations"
          ? all(workspaceChosen, (ctx) => (ctx.canManageMembers ? true : { reason: R.managerOnly }))
          : workspaceChosen,
    })
  ),
  page("page.workspaceTeamspaces", "workspaceTeamspaces", {
    aliases: ["teamspaces", "team spaces", "spaces", "shared notes"],
    available: workspaceChosen,
  }),
  row(
    "workspace.teamspaces",
    at("workspaceTeamspaces"),
    "settingsModal.sections.workspaceTeamspaces.description",
    {
      descriptionKey: "settingsPage.workspace.teamspaces.subtitleView",
      aliases: ["create teamspace", "join teamspace", "team spaces", "teamspace members"],
      available: workspaceChosen,
    }
  ),
  page("page.workspaceDeveloper", "workspaceDeveloper", {
    aliases: ["api keys", "developer", "tokens"],
    available: workspaceManager,
  }),
  row(
    "workspace.developer",
    at("workspaceDeveloper"),
    "settingsModal.sections.workspaceDeveloper.description",
    {
      aliases: ["api keys", "developer", "tokens", "workspace api key"],
      available: workspaceManager,
    }
  ),

  // ── App & Controls (the old Preferences, split into pages) ───────────────
  parent("page.general", "settingsNav.parents.app", "appearance", {
    descriptionKey: "settingsNav.parents.appDescription",
    aliases: ["preferences", "general", "options", "app", "controls"],
  }),
  page("page.appearance", "appearance", {
    aliases: ["appearance", "look", "theme", "language", "interface"],
  }),
  page("page.audio", "audio", {
    aliases: ["microphone", "mic", "sounds", "audio", "media"],
  }),
  page("page.notifications", "notifications", {
    aliases: ["notifications", "alerts"],
  }),
  page("page.floatingIcon", "floatingIcon", {
    aliases: ["pill", "overlay", "recording indicator", "floating icon"],
  }),
  page("page.startup", "startup", {
    aliases: ["startup", "launch"],
  }),
  page("page.noteFiles", "noteFiles", {
    aliases: ["note files", "markdown", "import", "granola", "export"],
  }),
  page("page.output", "output", {
    aliases: ["output", "paste", "clipboard", "insert text"],
  }),
  row("preferences.theme", APPEARANCE, "settingsPage.general.appearance.theme", {
    descriptionKey: "settingsPage.general.appearance.themeDescription",
    groupKey: "settingsPage.general.appearance.title",
    aliases: ["dark mode", "light mode", "night mode", "appearance", "color scheme", "theme"],
    aliasKeys: ["settingsSearch.aliases.darkMode"],
    value: "theme",
  }),
  row("preferences.sounds.dictation", AUDIO, "settingsPage.general.soundEffects.dictationSounds", {
    descriptionKey: "settingsPage.general.soundEffects.dictationSoundsDescription",
    groupKey: "settingsPage.general.soundEffects.title",
    aliases: ["sound", "audio cues", "beep", "chime", "sound effects"],
  }),
  row("preferences.sounds.pauseMedia", AUDIO, "settingsPage.general.soundEffects.pauseMedia", {
    descriptionKey: "settingsPage.general.soundEffects.pauseMediaDescription",
    groupKey: "settingsPage.general.soundEffects.title",
    aliases: ["pause music", "spotify", "media", "mute"],
  }),
  row("preferences.notifications", NOTIFICATIONS, "settingsPage.general.notifications.title", {
    descriptionKey: "settingsPage.general.notifications.description",
    aliases: ["notifications", "alerts", "toasts", "popups"],
  }),
  row(
    "preferences.notifications.disableAll",
    NOTIFICATIONS,
    "settingsPage.general.notifications.disableAll",
    {
      descriptionKey: "settingsPage.general.notifications.disableAllDescription",
      groupKey: "settingsPage.general.notifications.title",
      aliases: ["do not disturb", "mute notifications", "silence"],
    }
  ),
  row(
    "preferences.notifications.meetingDetection",
    NOTIFICATIONS,
    "settingsPage.general.notifications.meetingDetection",
    {
      descriptionKey: "settingsPage.general.notifications.meetingDetectionDescription",
      groupKey: "settingsPage.general.notifications.title",
      aliases: ["meeting detected", "zoom", "teams", "google meet"],
    }
  ),
  row(
    "preferences.notifications.calendarReminders",
    NOTIFICATIONS,
    "settingsPage.general.notifications.calendarReminders",
    {
      descriptionKey: "settingsPage.general.notifications.calendarRemindersDescription",
      groupKey: "settingsPage.general.notifications.title",
      aliases: ["calendar", "reminder", "upcoming meeting"],
    }
  ),
  row(
    "preferences.notifications.duration",
    NOTIFICATIONS,
    "settingsPage.general.notifications.duration",
    {
      descriptionKey: "settingsPage.general.notifications.durationDescription",
      groupKey: "settingsPage.general.notifications.title",
      aliases: [
        "toast duration",
        "how long",
        "stay on screen",
        "keep notifications",
        "disappear",
        "fade",
        "timeout",
      ],
    }
  ),
  row("dictation.output.autoPaste", OUTPUT, "settingsPage.general.clipboard.autoPaste", {
    descriptionKey: "settingsPage.general.clipboard.autoPasteDescription",
    groupKey: "settingsPage.general.clipboard.title",
    aliases: ["paste", "insert text", "type text", "clipboard", "output"],
  }),
  row(
    "dictation.output.keepInClipboard",
    OUTPUT,
    "settingsPage.general.clipboard.keepInClipboard",
    {
      descriptionKey: "settingsPage.general.clipboard.keepInClipboardDescription",
      groupKey: "settingsPage.general.clipboard.title",
      aliases: ["clipboard", "copy", "restore clipboard"],
    }
  ),
  row("notes.files.enabled", NOTE_FILES, "settings.noteFiles.title", {
    descriptionKey: "settings.noteFiles.description",
    aliases: ["markdown", "obsidian", "export notes", "files", "folder", "sync folder"],
  }),
  row("notes.files.path", NOTE_FILES, "settings.noteFiles.path", {
    groupKey: "settings.noteFiles.title",
    aliases: ["notes folder", "location", "directory"],
    available: requires("noteFiles", "notes.files.enabled"),
  }),
  row("notes.files.rebuild", NOTE_FILES, "settings.noteFiles.rebuild", {
    descriptionKey: "settings.noteFiles.rebuildDescription",
    groupKey: "settings.noteFiles.title",
    aliases: ["regenerate files", "reexport"],
    available: requires("noteFiles", "notes.files.enabled"),
  }),
  row("notes.import.granola", NOTE_FILES, "settings.granolaImport.title", {
    descriptionKey: "settings.granolaImport.description",
    aliases: ["import", "granola", "csv", "migrate notes"],
  }),
  row("preferences.floatingIcon", FLOATING, FLOATING_ICON, {
    descriptionKey: "settingsPage.general.floatingIcon.description",
    aliases: ["pill", "overlay", "bubble", "widget", "floating button", "indicator"],
  }),
  row("preferences.floatingIcon.autoHide", FLOATING, "settingsPage.general.floatingIcon.autoHide", {
    descriptionKey: "settingsPage.general.floatingIcon.autoHideDescription",
    groupKey: FLOATING_ICON,
    aliases: ["hide pill", "hide overlay"],
  }),
  row("preferences.floatingIcon.display", FLOATING, "settingsPage.general.floatingIcon.display", {
    descriptionKey: "settingsPage.general.floatingIcon.displayDescription",
    groupKey: FLOATING_ICON,
    aliases: ["monitor", "screen", "display", "multi monitor"],
  }),
  row(
    "preferences.floatingIcon.startPosition",
    FLOATING,
    "settingsPage.general.floatingIcon.startPosition",
    {
      descriptionKey: "settingsPage.general.floatingIcon.startPositionDescription",
      groupKey: FLOATING_ICON,
      aliases: ["position", "corner", "placement", "where"],
    }
  ),
  row("preferences.recording.style", FLOATING, "settingsPage.general.floatingIcon.recordingStyle", {
    groupKey: FLOATING_ICON,
    aliases: ["recording indicator", "rec", "waveform", "orb"],
  }),
  row(
    "preferences.recording.elapsed",
    FLOATING,
    "settingsPage.general.floatingIcon.recordingShowElapsed",
    {
      descriptionKey: "settingsPage.general.floatingIcon.recordingShowElapsedDescription",
      groupKey: FLOATING_ICON,
      aliases: ["timer", "elapsed time", "duration"],
    }
  ),
  row("preferences.recording.color", FLOATING, "settingsPage.general.floatingIcon.recordingColor", {
    descriptionKey: "settingsPage.general.floatingIcon.recordingColorDescription",
    groupKey: FLOATING_ICON,
    aliases: ["color", "colour", "accent"],
  }),
  row(
    "preferences.recording.colorByMode",
    FLOATING,
    "settingsPage.general.floatingIcon.recordingColorByMode",
    {
      descriptionKey: "settingsPage.general.floatingIcon.recordingColorByModeDescription",
      groupKey: FLOATING_ICON,
      aliases: ["color", "colour", "mode color"],
    }
  ),
  row(
    "preferences.recording.assistantColor",
    FLOATING,
    "settingsPage.general.floatingIcon.recordingAssistantColor",
    {
      groupKey: FLOATING_ICON,
      aliases: ["color", "colour"],
      available: requires("colorByMode", "preferences.recording.colorByMode"),
    }
  ),
  row(
    "preferences.recording.translationColor",
    FLOATING,
    "settingsPage.general.floatingIcon.recordingTranslationColor",
    {
      groupKey: FLOATING_ICON,
      aliases: ["color", "colour"],
      available: requires("colorByMode", "preferences.recording.colorByMode"),
    }
  ),
  row("preferences.recording.edgeStrip", FLOATING, "settingsPage.general.floatingIcon.edgeStrip", {
    descriptionKey: "settingsPage.general.floatingIcon.edgeStripDescription",
    groupKey: FLOATING_ICON,
    aliases: ["border", "frame", "screen edge", "glow"],
  }),
  row("preferences.recording.tray", FLOATING, "settingsPage.general.floatingIcon.recordingTray", {
    descriptionKey: "settingsPage.general.floatingIcon.recordingTrayDescription",
    groupKey: FLOATING_ICON,
    aliases: ["tray icon", "system tray", "menu bar"],
  }),
  row(
    "preferences.recording.reminder",
    FLOATING,
    "settingsPage.general.floatingIcon.recordingReminder",
    {
      descriptionKey: "settingsPage.general.floatingIcon.recordingReminderDescription",
      groupKey: FLOATING_ICON,
      aliases: ["still recording", "reminder", "forgot"],
    }
  ),
  row("preferences.uiLanguage", APPEARANCE, "settings.language.uiLabel", {
    descriptionKey: "settings.language.uiDescription",
    groupKey: "settings.language.sectionTitle",
    aliases: ["language", "interface language", "display language", "locale", "translation"],
    value: "uiLanguage",
  }),
  row("dictation.language", RECOGNITION, "settings.language.transcriptionLabel", {
    descriptionKey: "settings.language.transcriptionDescription",
    groupKey: "settings.language.sectionTitle",
    aliases: ["spoken language", "dictation language", "language", "auto detect"],
    value: "transcriptionLanguage",
  }),
  row("dictation.language.chineseScript", RECOGNITION, "settings.language.chineseScriptLabel", {
    descriptionKey: "settings.language.chineseScriptDescription",
    groupKey: "settings.language.sectionTitle",
    aliases: ["simplified", "traditional", "chinese", "mandarin"],
    available: requires("autoLanguage", "dictation.language", R.autoLanguageOnly),
  }),
  row("dictation.recognition.dictionaryOrder", RECOGNITION, "settingsPage.dictionaryOrder.title", {
    descriptionKey: "settingsPage.dictionaryOrder.description",
    aliases: [
      "dictionary",
      "custom words",
      "vocabulary",
      "word order",
      "priority",
      "phrase list",
      "evidence",
      "speech misses",
      "pinned",
      "prompt",
    ],
  }),
  row("dictation.recognition.quietEmpty", RECOGNITION, "settingsPage.quietEmptyDictation.title", {
    descriptionKey: "settingsPage.quietEmptyDictation.description",
    aliases: [
      "empty dictation",
      "no text",
      "nothing heard",
      "silence",
      "no audio",
      "didn't catch that",
      "error card",
      "short dictation",
    ],
  }),
  row("preferences.startup.launchAtLogin", STARTUP, "settingsPage.general.startup.launchAtLogin", {
    descriptionKey: "settingsPage.general.startup.launchAtLoginDescription",
    groupKey: "settingsPage.general.startup.title",
    aliases: ["autostart", "auto start", "start with windows", "login item", "boot", "startup"],
    aliasKeys: ["settingsSearch.aliases.autostart"],
  }),
  row(
    "preferences.startup.startMinimized",
    STARTUP,
    "settingsPage.general.startup.startMinimized",
    {
      descriptionKey: "settingsPage.general.startup.startMinimizedDescription",
      groupKey: "settingsPage.general.startup.title",
      aliases: ["tray", "background", "hidden", "minimized"],
    }
  ),
  row("preferences.microphone", AUDIO, "settingsPage.general.microphone.title", {
    descriptionKey: "settingsPage.general.microphone.description",
    aliases: ["mic", "microphone", "input device", "headset", "audio input"],
  }),
  row("preferences.microphone.device", AUDIO, "microphoneSettings.inputDevice", {
    descriptionKey: "microphoneSettings.helpText",
    groupKey: "settingsPage.general.microphone.title",
    aliases: ["mic", "input device", "headset", "built-in microphone", "usb mic"],
  }),
  row("preferences.microphone.warmHold", AUDIO, "microphoneSettings.warmHold.label", {
    descriptionKey: "microphoneSettings.warmHold.description",
    groupKey: "settingsPage.general.microphone.title",
    aliases: ["keep microphone open", "latency", "warm", "mic delay"],
  }),
  row("dictation.output.autoLearn", OUTPUT, "settingsPage.dictionary.autoLearnTitle", {
    descriptionKey: "settingsPage.dictionary.autoLearnDescription",
    aliases: [
      "dictionary",
      "corrections",
      "learn words",
      "vocabulary",
      "auto-learn",
      "suggestions",
      "suggest",
    ],
  }),
  row("dictation.output.waylandPaste", OUTPUT, "settingsPage.general.waylandPaste.title", {
    descriptionKey: "settingsPage.general.waylandPaste.description",
    aliases: ["ydotool", "wtype", "paste", "linux", "wayland", "xclip"],
    available: (ctx) =>
      ctx.platform === "linux" && ctx.isWayland !== false ? true : { reason: R.waylandOnly },
  }),

  // ── Hotkeys ──────────────────────────────────────────────────────────────
  page("page.hotkeys", "hotkeys", {
    aliases: ["shortcuts", "keyboard", "keybindings", "hotkeys"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
  }),
  row("hotkeys.dictation", HOTKEYS, "settingsPage.general.hotkey.title", {
    descriptionKey: "settingsPage.general.hotkey.description",
    aliases: ["shortcut", "keybinding", "hotkey", "trigger", "key", "globe", "fn"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
    value: "hotkey.dictation",
  }),
  row("hotkeys.activationMode", HOTKEYS, "settingsPage.general.hotkey.activationMode", {
    fallbackAnchor: "hotkeys.dictation",
    groupKey: "settingsPage.general.hotkey.title",
    aliases: ["push to talk", "ptt", "hold to talk", "walkie talkie", "toggle", "tap", "hold"],
    aliasKeys: ["settingsSearch.aliases.pushToTalk", "common.tap", "common.hold"],
    value: "activationMode",
  }),
  row("hotkeys.assistant", HOTKEYS, "settingsPage.general.voiceAgentHotkey.title", {
    descriptionKey: "settingsPage.general.voiceAgentHotkey.description",
    aliases: ["shortcut", "hotkey", "voice agent", "assistant", "agent"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
    value: "hotkey.assistant",
    available: agentAllowed,
  }),
  row("hotkeys.translation", HOTKEYS, "settingsPage.general.translationHotkey.title", {
    descriptionKey: "settingsPage.general.translationHotkey.description",
    aliases: ["shortcut", "hotkey", "translate"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
    value: "hotkey.translation",
  }),
  row("hotkeys.review", HOTKEYS, "settingsPage.general.reviewHotkey.title", {
    descriptionKey: "settingsPage.general.reviewHotkey.description",
    aliases: ["shortcut", "hotkey", "review", "rate", "feedback", "last dictation", "history"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
    value: "hotkey.review",
  }),
  row("hotkeys.meeting", HOTKEYS, "settingsPage.general.meetingHotkey.title", {
    descriptionKey: "settingsPage.general.meetingHotkey.description",
    aliases: ["shortcut", "hotkey", "meeting", "record meeting", "note recording"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
    value: "hotkey.meeting",
  }),
  row("hotkeys.meetingLayout", HOTKEYS, "settingsPage.general.meetingHotkey.layoutLabel", {
    groupKey: "settingsPage.general.meetingHotkey.title",
    aliases: ["side panel", "full width", "layout", "window"],
  }),
  row("hotkeys.styles", HOTKEYS, "settingsPage.general.styleHotkeys.title", {
    descriptionKey: "settingsPage.general.styleHotkeys.description",
    aliases: ["shortcut", "hotkey", "style", "per style"],
    aliasKeys: ["settingsSearch.aliases.shortcut"],
    value: "hotkey.styles",
  }),
  row("hotkeys.cancel", HOTKEYS, "settingsHotkeys.cancel.title", {
    descriptionKey: "settingsHotkeys.cancel.description",
    aliases: ["cancel", "escape", "esc", "stop recording", "abort", "discard"],
  }),

  // ── Dictation (Overview, Recognition; Live Recording and File Transcription) ──
  parent("page.dictation", "settingsNav.parents.dictation", "overview", {
    descriptionKey: "settingsNav.parents.dictationDescription",
    aliases: ["dictation", "dictate", "voice typing"],
  }),
  page("page.overview", "overview", {
    aliases: ["overview", "pipeline", "flow", "how dictation works", "steps", "last dictation"],
  }),
  row("dictation.overview.pipeline", OVERVIEW, "settingsOverview.pipeline.title", {
    descriptionKey: "settingsOverview.pipeline.note",
    aliases: ["pipeline", "flow", "steps", "order", "how it works"],
  }),
  row("dictation.overview.lastDictation", OVERVIEW, "settingsOverview.last.title", {
    descriptionKey: "settingsOverview.last.description",
    aliases: ["last dictation", "step history", "view steps", "what happened", "recent"],
  }),
  page("page.speechToText.dictation", "recognition", {
    aliases: ["dictation", "stt", "speech to text", "transcription", "asr", "speech recognition"],
  }),
  parent("page.notes", "settingsNav.parents.notes", "liveRecording", {
    descriptionKey: "settingsNav.parents.notesDescription",
    aliases: ["notes", "meetings", "uploads"],
  }),
  page("page.speechToText.noteRecording", "liveRecording", {
    aliases: ["meeting", "note recording", "stt", "speech to text"],
  }),
  page("page.speechToText.upload", "fileTranscription", {
    aliases: ["upload", "audio file", "file transcription", "stt", "speech to text"],
  }),
  row("dictation.stt.engine", RECOGNITION, "settingsSearch.titles.dictationEngine", {
    descriptionKey: "settingsSearch.descriptions.engine",
    value: "stt.dictation",
    aliases: [
      "speech to text",
      "stt",
      "transcription",
      "engine",
      "model",
      "whisper",
      "parakeet",
      "cohere",
      "local model",
      "openai",
      "groq",
      "deepgram",
      "assemblyai",
      "elevenlabs",
      "mistral",
      "azure speech",
      "mai-transcribe",
      "api key",
      "self-hosted",
      "enterprise",
    ],
  }),
  row("dictation.stt.preview", RECOGNITION, "settingsPage.transcription.transcriptionPreview", {
    descriptionKey: "settingsPage.transcription.transcriptionPreviewDescription",
    // Also hidden under a managed enterprise engine, which the context doesn't see.
    fallbackAnchor: "dictation.stt.engine",
    aliases: ["live preview", "streaming", "realtime", "real-time"],
    available: requires("transcriptionPreview", "dictation.stt.engine", R.streamingOnly),
  }),
  row("dictation.stt.vad", RECOGNITION, VAD_GROUP, {
    descriptionKey: "settingsPage.transcription.vad.description",
    aliases: ["vad", "silero", "voice activity detection", "silence", "hallucination"],
    available: vadAvailable,
  }),
  ...(["dictation", "noteRecording", "meeting"] as const).map((toggle) =>
    row(
      `dictation.stt.vad.${toggle}`,
      RECOGNITION,
      `settingsPage.transcription.vad.toggles.${toggle}.title`,
      {
        descriptionKey: `settingsPage.transcription.vad.toggles.${toggle}.description`,
        groupKey: VAD_GROUP,
        aliases: ["vad", "silero"],
        available: vadAvailable,
      }
    )
  ),
  ...VAD_FIELDS.map(([field, aliases]) =>
    row(
      `dictation.stt.vad.${field}`,
      RECOGNITION,
      `settingsPage.transcription.vad.fields.${field}.label`,
      {
        descriptionKey: `settingsPage.transcription.vad.fields.${field}.info`,
        anchor: "dictation.stt.vad.fields",
        groupKey: VAD_GROUP,
        aliases: ["vad", ...aliases],
        available: vadAvailable,
      }
    )
  ),
  // The organization's managed audio (Azure or a private gateway, #2989): this device's
  // credentials and tests. Shown only while the organization's config has an audio record.
  row("dictation.stt.enterpriseAudio", RECOGNITION, "enterprise.audio.title", {
    descriptionKey: "enterprise.audio.description",
    fallbackAnchor: "dictation.stt.engine",
    aliases: [
      "enterprise",
      "organization",
      "managed",
      "gateway",
      "proxy",
      "credential",
      "bootstrap",
      "azure",
    ],
    aliasKeys: ["enterprise.audio.gateway"],
    available: signedIn,
  }),
  row("dictation.stt.gpu", RECOGNITION, "settingsPage.transcription.gpuDevice.title", {
    descriptionKey: "settingsPage.transcription.gpuDevice.description",
    fallbackAnchor: "dictation.stt.engine",
    aliases: ["gpu", "cuda", "nvidia", "graphics card", "video card"],
    available: multiGpu,
  }),
  row("notes.recording.engine", LIVE_RECORDING, "settingsSearch.titles.noteRecordingEngine", {
    descriptionKey: "settingsSearch.descriptions.engine",
    value: "stt.noteRecording",
    aliases: [
      "meeting",
      "note recording",
      "speech to text",
      "stt",
      "streaming",
      "whisper",
      "parakeet",
      "deepgram",
      "assemblyai",
      "model",
    ],
  }),
  row(
    "notes.recording.speakerDetection",
    LIVE_RECORDING,
    "settings.meeting.speakerDetection.title",
    {
      descriptionKey: "settings.meeting.speakerDetection.description",
      aliases: ["diarization", "speakers", "who said", "speaker labels"],
    }
  ),
  row(
    "notes.recording.echoCancellation",
    LIVE_RECORDING,
    "settingsPage.transcription.aec.toggle.title",
    {
      descriptionKey: "settingsPage.transcription.aec.toggle.description",
      aliases: ["aec", "echo", "speakers", "feedback"],
    }
  ),
  row("notes.upload.engine", FILE_TRANSCRIPTION, "settingsSearch.titles.uploadEngine", {
    descriptionKey: "settingsSearch.descriptions.engine",
    value: "stt.upload",
    aliases: ["upload", "audio file", "file", "speech to text", "stt", "whisper", "model"],
  }),

  // ── Cleanup, Styles, Voice Assistant, Translation, Note Formatting, Chat ──
  page("page.llms.dictationCleanup", "cleanup", {
    aliases: ["cleanup", "llm", "ai cleanup", "language model"],
  }),
  page("page.toneStyle", "toneStyle", {
    aliases: ["tone", "tone and style", "voice", "formal", "casual", "writing style", "per app"],
  }),
  page("page.styles", "styles", {
    aliases: ["styles", "style studio", "restyle", "tone"],
  }),
  page("page.llms.dictationAgent", "assistant", {
    aliases: ["assistant", "voice agent", "agent", "voice assistant"],
    available: agentAllowed,
  }),
  page("page.llms.dictationTranslation", "translation", {
    aliases: ["translate", "translation"],
  }),
  page("page.llms.noteFormatting", "noteFormatting", {
    aliases: ["notes", "summary", "formatting", "note formatting"],
  }),
  page("page.llms.chatIntelligence", "chat", {
    aliases: ["chat", "agent"],
    available: agentAllowed,
  }),
  row("dictation.cleanup.enabled", CLEANUP, "settingsPage.aiModels.enableTextCleanup", {
    descriptionKey: "settingsPage.aiModels.enableTextCleanupDescription",
    aliases: [
      "cleanup",
      "llm",
      "ai cleanup",
      "post-processing",
      "grammar",
      "punctuation",
      "filler",
    ],
  }),
  ...llmEditor(
    "dictation.cleanup.model",
    CLEANUP,
    "dictationCleanup",
    "settingsSearch.titles.cleanupModel",
    cleanupOn,
    ["cleanup"]
  ),
  row("dictation.cleanup.gpu", CLEANUP, "settingsPage.intelligence.gpuDevice.title", {
    descriptionKey: "settingsPage.intelligence.gpuDevice.description",
    fallbackAnchor: "dictation.cleanup.model",
    aliases: ["gpu", "cuda", "nvidia", "graphics card"],
    available: all(cleanupOn, multiGpu),
  }),
  row("dictation.cleanup.dictionaryWords", CLEANUP, "settingsPage.cleanupDictionary.title", {
    descriptionKey: "settingsPage.cleanupDictionary.description",
    aliases: [
      "dictionary",
      "words",
      "tokens",
      "prompt size",
      "vocabulary",
      "custom words",
      "everyday words",
      "common words",
      "categories",
    ],
    aliasKeys: ["settingsPage.cleanupDictionary.options.noEveryday"],
    available: cleanupOn,
  }),
  row(
    "dictation.cleanup.dictionaryGrouping",
    CLEANUP,
    "settingsPage.cleanupDictionaryGrouping.title",
    {
      descriptionKey: "settingsPage.cleanupDictionaryGrouping.description",
      aliases: [
        "dictionary",
        "categories",
        "group",
        "people",
        "names",
        "work terms",
        "everyday words",
        "cleanup prompt",
      ],
      aliasKeys: [
        "dictionary.categories.names.people",
        "dictionary.categories.names.work",
        "dictionary.categories.names.everyday",
      ],
      available: cleanupOn,
    }
  ),
  row("dictation.cleanup.prompt", CLEANUP, "settingsPage.prompts.title", {
    descriptionKey: "settingsPage.prompts.description",
    aliases: ["prompt studio", "system prompt", "instructions", "custom prompt", "test set"],
  }),
  // Upstream's Tone & Style (#2654): a tone per kind of app for cleanup, the assistant and chat.
  row("dictation.toneStyle.enabled", TONE_STYLE, "toneStyle.settings.enabled", {
    descriptionKey: "toneStyle.settings.enabledDescription",
    aliases: ["tone", "tones", "voices", "tone and style", "standard tone", "writing style"],
  }),
  row("dictation.toneStyle.tones", TONE_STYLE, "settingsSearch.titles.toneStyleTones", {
    descriptionKey: "toneStyle.description",
    aliases: ["tone", "formal", "casual", "personal messages", "work messages", "email", "apps"],
    aliasKeys: [
      "toneStyle.categories.personal.title",
      "toneStyle.categories.work.title",
      "toneStyle.categories.email.title",
      "toneStyle.categories.other.title",
    ],
  }),
  row("dictation.styles", STYLES, "styles.section.title", {
    descriptionKey: "styles.section.description",
    aliases: ["style studio", "tone", "formal", "email", "restyle", "rewrite"],
  }),
  row("dictation.styles.dictationStyle", STYLES, "styles.picker.label", {
    descriptionKey: "styles.picker.description",
    groupKey: "styles.section.title",
    aliases: ["default style", "style", "plain"],
  }),
  row("dictation.styles.list", STYLES, "styles.list.title", {
    groupKey: "styles.section.title",
    aliases: ["new style", "styles", "custom style"],
  }),
  row("assistant.enabled", ASSISTANT, "dictationAgent.enabled", {
    descriptionKey: "dictationAgent.enabledDescription",
    aliases: ["voice agent", "assistant", "agent", "command mode", "wake word", "hey"],
    available: agentAllowed,
  }),
  ...llmEditor(
    "assistant.model",
    ASSISTANT,
    "dictationAgent",
    "settingsSearch.titles.assistantModel",
    assistantOn,
    ["assistant", "agent"]
  ),
  row("assistant.screenContext", ASSISTANT, "dictationAgent.screenContext.enable", {
    descriptionKey: "dictationAgent.screenContext.enableDescription",
    groupKey: "dictationAgent.screenContext.title",
    aliases: ["screenshot", "screen", "vision", "screen capture", "context"],
    // Rendered (off, "managed by your organization") even when policy blocks it.
    available: assistantOn,
  }),
  row("assistant.visionOverride", ASSISTANT, "dictationAgent.screenContext.visionModel", {
    descriptionKey: "dictationAgent.screenContext.visionModelDescription",
    groupKey: "dictationAgent.screenContext.title",
    aliases: ["vision", "image model", "multimodal", "screenshot model"],
    value: "llm.dictationAgentVision",
    available: all(screenContextOn, (ctx) =>
      ctx.visionOverrideAllowed ? true : { reason: R.managedByOrg }
    ),
  }),
  row("assistant.name", ASSISTANT, "settingsPage.agentConfig.agentName", {
    descriptionKey: "settingsPage.agentConfig.helper",
    groupKey: "settingsPage.agentConfig.title",
    aliases: ["agent name", "wake word", "name", "hey", "call"],
    value: "agentName",
    available: agentAllowed,
  }),
  row("assistant.prompt", ASSISTANT, "dictationAgent.prompt.title", {
    descriptionKey: "dictationAgent.prompt.description",
    aliases: ["system prompt", "instructions", "prompt studio"],
    available: assistantOn,
  }),
  row("translation.enabled", TRANSLATION, "dictationTranslation.enabled", {
    descriptionKey: "dictationTranslation.enabledDescription",
    aliases: ["translate", "translator", "interpreter", "translation"],
  }),
  row("translation.source", TRANSLATION, "dictationTranslation.sourceLanguage", {
    descriptionKey: "dictationTranslation.sourceLanguageDescription",
    aliases: ["source language", "from language", "spoken language"],
    available: translationOn,
  }),
  row("translation.targets", TRANSLATION, "dictationTranslation.targetsLabel", {
    descriptionKey: "dictationTranslation.maxTargets",
    aliases: ["target language", "to language", "translate to"],
    value: "translationTargets",
    available: translationOn,
  }),
  ...llmEditor(
    "translation.model",
    TRANSLATION,
    "dictationTranslation",
    "settingsSearch.titles.translationModel",
    translationOn,
    ["translate", "translation"]
  ),
  row("translation.prompt", TRANSLATION, "dictationTranslation.prompt.title", {
    descriptionKey: "dictationTranslation.prompt.description",
    aliases: ["translation prompt", "instructions", "system prompt"],
    available: translationOn,
  }),
  row(
    "notes.formatting.autoTitle",
    NOTE_FORMATTING,
    "settingsPage.noteFormatting.autoGenerateTitle",
    {
      descriptionKey: "settingsPage.noteFormatting.autoGenerateTitleDescription",
      aliases: ["note title", "auto title", "rename notes"],
    }
  ),
  ...llmEditor(
    "notes.formatting.model",
    NOTE_FORMATTING,
    "noteFormatting",
    "settingsSearch.titles.noteFormattingModel",
    () => true,
    ["summary", "meeting notes", "enhance", "summarize", "formatting"]
  ),
  ...llmEditor(
    "chat.model",
    CHAT,
    "chatIntelligence",
    "settingsSearch.titles.chatModel",
    agentAllowed,
    ["chat", "agent"]
  ),
  row("chat.prompt", CHAT, "agentMode.settings.systemPrompt", {
    descriptionKey: "agentMode.settings.systemPromptDescription",
    aliases: ["chat prompt", "instructions", "custom instructions", "persona"],
    available: agentAllowed,
  }),

  // ── AI Connections & Local Models ────────────────────────────────────────
  page("page.connections", "connections", {
    aliases: [
      "api key",
      "api keys",
      "keys",
      "credentials",
      "providers",
      "connections",
      "accounts",
      "sign in",
      "byok",
      "local models",
      "downloads",
    ],
  }),
  row("connections.providers", CONNECTIONS, "connections.sections.providers.title", {
    descriptionKey: "connections.sections.providers.description",
    aliases: ["api key", "api keys", "keys", "byok", "credentials", "replace key", "remove key"],
  }),
  // The connection checks' summary line, with Check all.
  row("connections.status", CONNECTIONS, "connections.health.search.title", {
    descriptionKey: "connections.health.search.description",
    groupKey: "connections.sections.providers.title",
    aliases: [
      "check connection",
      "check connections",
      "check all",
      "connection status",
      "connection check",
      "test connection",
      "test key",
      "key rejected",
      "key works",
      "invalid key",
      "rate limited",
      "is my key working",
    ],
    aliasKeys: [
      "connections.health.summary.checkAll",
      "connections.health.states.rejected",
      "connections.health.search.alias",
    ],
  }),
  ...CONNECTION_PROVIDERS.map((provider) =>
    row(connectionAnchor(provider.id), CONNECTIONS, `connections.names.${provider.id}`, {
      descriptionKey: "connections.search.providerDescription",
      groupKey: "connections.sections.providers.title",
      aliases: [
        ...new Set(["api key", "key", `${provider.id} key`, ...PROVIDER_ALIASES[provider.id]]),
      ],
      // Any provider can sit in the folded group ("Add a provider" / "More providers").
      reveal: { expand: ["connections.more"] },
    })
  ),
  row("connections.copilot", CONNECTIONS, "connections.names.copilot", {
    descriptionKey: "connections.search.copilotDescription",
    groupKey: "connections.sections.providers.title",
    aliases: ["copilot sign in", "github copilot", "github", "sign in", "sign out", "copilot"],
    reveal: { expand: ["connections.more"] },
  }),
  row("connections.cloud", CONNECTIONS, "connections.names.cloud", {
    descriptionKey: "connections.search.cloudDescription",
    groupKey: "connections.sections.providers.title",
    aliases: ["openwhispr cloud", "cloud", "automatic", "openwhispr account"],
    reveal: { expand: ["connections.more"] },
  }),
  row("connections.custom", CONNECTIONS, "connections.custom.title", {
    descriptionKey: "connections.custom.search.description",
    groupKey: "connections.sections.providers.title",
    aliases: [
      "azure",
      "azure openai",
      "foundry",
      "little buddy",
      "openai compatible",
      "custom endpoint",
      "custom connection",
      "deployment",
    ],
  }),
  row("connections.endpoints", CONNECTIONS, "connections.sections.endpoints.title", {
    descriptionKey: "connections.sections.endpoints.description",
    aliases: [
      "self hosted",
      "self-hosted",
      "custom endpoint",
      "custom provider",
      "base url",
      "openai compatible",
      "ollama",
      "lm studio",
      "llama.cpp",
      "vllm",
      "lan server",
    ],
  }),
  row("connections.localModels", CONNECTIONS, "connections.sections.local.title", {
    descriptionKey: "connections.sections.local.description",
    aliases: [
      "local model",
      "local models",
      "download",
      "download model",
      "delete model",
      "disk space",
      "offline",
      "whisper",
      "parakeet",
      "cohere",
      "gguf",
      "qwen",
      "llama",
      "gemma",
      "embedding",
    ],
  }),
  row("connections.keepLoaded", CONNECTIONS, "reasoning.keepModelLoaded.label", {
    descriptionKey: "reasoning.keepModelLoaded.help",
    groupKey: "connections.sections.local.title",
    aliases: ["keep loaded", "cold start", "memory", "unload", "warm"],
  }),
  row("connections.gpu.transcription", CONNECTIONS, "settingsPage.transcription.gpuDevice.title", {
    descriptionKey: "settingsPage.transcription.gpuDevice.description",
    groupKey: "connections.sections.local.title",
    fallbackAnchor: "connections.localModels",
    aliases: ["gpu", "cuda", "nvidia", "graphics card", "video card"],
    available: multiGpu,
  }),
  row("connections.gpu.intelligence", CONNECTIONS, "settingsPage.intelligence.gpuDevice.title", {
    descriptionKey: "settingsPage.intelligence.gpuDevice.description",
    groupKey: "connections.sections.local.title",
    fallbackAnchor: "connections.localModels",
    aliases: ["gpu", "cuda", "nvidia", "graphics card", "video card"],
    available: multiGpu,
  }),
  row("connections.enterprise", CONNECTIONS, "connections.sections.enterprise.title", {
    descriptionKey: "connections.sections.enterprise.description",
    aliases: ["enterprise", "azure", "azure openai", "bedrock", "aws", "vertex", "managed"],
  }),

  // ── Privacy & Data ───────────────────────────────────────────────────────
  page("page.privacyData", "privacyData", {
    aliases: ["privacy", "data", "permissions"],
  }),
  row("privacy.cloud", PRIVACY, "settingsPage.openWhisprCloud.label", {
    descriptionKey: "settingsPage.openWhisprCloud.description",
    aliases: ["cloud", "account", "offline", "local only", "no internet", "airplane"],
  }),
  row("privacy.cloudBackup", PRIVACY, "settingsPage.privacy.cloudBackup", {
    descriptionKey: "settingsPage.privacy.cloudBackupDescription",
    fallbackAnchor: "privacy.cloud",
    aliases: ["backup", "sync", "cloud notes", "sync notes"],
    available: signedIn,
  }),
  row("privacy.insightsSync", PRIVACY, "settingsPage.privacy.insightsSync", {
    descriptionKey: "settingsPage.privacy.insightsSyncDescription",
    aliases: ["insights", "stats", "statistics", "sync"],
    available: cloudOn,
  }),
  row("privacy.leaderboard", PRIVACY, "insights.leaderboard.title", {
    descriptionKey: "settingsPage.privacy.leaderboardDescription",
    aliases: ["leaderboard", "ranking", "compete"],
    available: cloudOn,
  }),
  row("privacy.usageAnalytics", PRIVACY, "settingsPage.privacy.usageAnalytics", {
    descriptionKey: "settingsPage.privacy.usageAnalyticsDescription",
    aliases: ["telemetry", "analytics", "tracking", "usage data"],
    available: cloudOn,
  }),
  // The signed model catalog (#3081) comes from GitHub, so it stays with Cloud off.
  row("privacy.modelListUpdates", PRIVACY, "settingsPage.privacy.modelListUpdates", {
    descriptionKey: "settingsPage.privacy.modelListUpdatesDescription",
    aliases: ["model list", "model catalog", "model registry", "new models", "retired models"],
  }),
  row("privacy.history", PRIVACY, "settingsPage.privacy.dataRetention", {
    descriptionKey: "settingsPage.privacy.dataRetentionDescription",
    aliases: ["history", "save transcriptions", "transcript history", "local history"],
  }),
  row("privacy.transcriptRetention", PRIVACY, "settingsPage.privacy.transcriptRetention", {
    descriptionKey: "settingsPage.privacy.transcriptRetentionDescription",
    aliases: [
      "delete history",
      "retention",
      "auto delete",
      "keep transcripts",
      "6 months",
      "1 year",
    ],
  }),
  row("privacy.saveDiscarded", PRIVACY, "settingsPage.privacy.saveDiscarded", {
    descriptionKey: "settingsPage.privacy.saveDiscardedDescription",
    aliases: ["cancelled", "discarded", "canceled recordings"],
  }),
  // Summaries of what Storage manages; the settings themselves moved there.
  row("privacy.recordingsSummary", PRIVACY, "settingsPage.privacy.recordingsSummary.label", {
    aliases: ["recordings summary", "manage recordings"],
    summary: true,
  }),
  row("privacy.logsSummary", PRIVACY, "settingsPage.privacy.logsSummary.label", {
    aliases: ["logs summary", "manage logs"],
    summary: true,
  }),
  row("privacy.permissions", PRIVACY, "settingsPage.permissions.title", {
    descriptionKey: "settingsPage.permissions.description",
    aliases: ["permissions", "access", "allow"],
  }),
  row("privacy.permissions.microphone", PRIVACY, "settingsPage.permissions.microphoneTitle", {
    descriptionKey: "settingsPage.permissions.microphoneDescription",
    groupKey: "settingsPage.permissions.title",
    aliases: ["mic permission", "microphone access", "allow microphone"],
  }),
  row("privacy.permissions.accessibility", PRIVACY, "settingsPage.permissions.accessibilityTitle", {
    descriptionKey: "settingsPage.permissions.accessibilityDescription",
    groupKey: "settingsPage.permissions.title",
    aliases: ["accessibility", "paste permission", "macos"],
    available: onPlatform("darwin", R.macOnly),
  }),
  row("privacy.permissions.systemAudio", PRIVACY, "settingsPage.permissions.systemAudioTitle", {
    descriptionKey: "settingsPage.permissions.systemAudioDescription",
    fallbackAnchor: "privacy.permissions",
    groupKey: "settingsPage.permissions.title",
    aliases: ["system audio", "screen recording", "loopback", "meeting audio"],
  }),
  row(
    "privacy.permissions.resetAccessibility",
    PRIVACY,
    "settingsPage.permissions.resetAccessibility.label",
    {
      descriptionKey: "settingsPage.permissions.resetAccessibility.rowDescription",
      groupKey: "settingsPage.permissions.title",
      aliases: ["troubleshoot", "reset permissions", "paste not working"],
      available: onPlatform("darwin", R.macOnly),
    }
  ),

  // ── Storage ──────────────────────────────────────────────────────────────
  // Only words for the page as a whole: logs, recordings, cache and the
  // database each have a row of their own that should win.
  page("page.storage", "storage", {
    aliases: ["storage", "disk space", "disk usage", "where data lives", "where are my files"],
  }),
  row("storage.inventory", STORAGE, "settingsPage.storage.overview.title", {
    descriptionKey: "settingsPage.storage.overview.description",
    aliases: [
      "disk space",
      "disk usage",
      "storage",
      "size",
      "what takes space",
      "where are my files",
      "where data lives",
    ],
  }),
  // These two keep their ids from when audio retention and storage were on Privacy & Data.
  row("privacy.audioRetention", STORAGE, "settingsPage.storage.recordings.retention.label", {
    descriptionKey: "settingsPage.storage.recordings.retention.description",
    groupKey: "settingsPage.storage.recordings.title",
    aliases: [
      "recordings",
      "audio files",
      "keep audio",
      "keep recordings",
      "audio retention",
      "retention",
      "delete audio",
      "6 months",
      "1 year",
    ],
  }),
  row("privacy.audioStorage", STORAGE, "settingsPage.storage.recordings.folder.label", {
    groupKey: "settingsPage.storage.recordings.title",
    aliases: [
      "disk space",
      "delete audio",
      "clear audio",
      "clear recordings",
      "delete recordings",
      "recordings size",
      "storage",
    ],
    aliasKeys: ["settingsPage.storage.recordings.clear.button"],
  }),
  row("storage.recordings.quality", STORAGE, "settingsPage.storage.recordings.quality.label", {
    descriptionKey: "settingsPage.storage.recordings.quality.description",
    groupKey: "settingsPage.storage.recordings.title",
    aliases: [
      "recording quality",
      "audio quality",
      "bitrate",
      "kbps",
      "opus",
      "file size",
      "smaller recordings",
      "compress audio",
    ],
  }),
  row("storage.recordings.folder", STORAGE, "settingsPage.storage.recordings.folder.open", {
    groupKey: "settingsPage.storage.recordings.title",
    aliases: [
      "recordings folder",
      "audio folder",
      "open recordings folder",
      "where are my recordings",
      "where are my files",
      "folder",
    ],
  }),
  // These two keep their ids from when the debug switch and the logs folder were on System.
  row("system.developer.debug", STORAGE, "settingsPage.storage.logs.level.label", {
    descriptionKey: "settingsPage.storage.logs.level.description",
    groupKey: "settingsPage.storage.logs.title",
    aliases: [
      "debug",
      "debug mode",
      "debug logging",
      "logs",
      "logging",
      "log level",
      "diagnostics",
      "verbose",
      "troubleshoot",
      "problems only",
      "everything",
      "turn off logging",
    ],
  }),
  row("system.developer.logs", STORAGE, "settingsPage.storage.logs.folder.label", {
    groupKey: "settingsPage.storage.logs.title",
    aliases: ["logs", "log file", "log folder", "open logs folder", "log size", "logs size"],
  }),
  row("storage.logs.retention", STORAGE, "settingsPage.storage.logs.retention.label", {
    descriptionKey: "settingsPage.storage.logs.retention.description",
    groupKey: "settingsPage.storage.logs.title",
    aliases: ["log retention", "keep logs", "delete old logs", "logs", "logging", "log size"],
  }),
  row("storage.logs.text", STORAGE, "settingsPage.storage.logs.text.label", {
    descriptionKey: "settingsPage.storage.logs.text.description",
    groupKey: "settingsPage.storage.logs.title",
    aliases: ["dictated text in logs", "log text", "text snippets", "logs", "logging", "privacy"],
  }),
  row("storage.logs.clear", STORAGE, "settingsPage.storage.logs.clear.button", {
    groupKey: "settingsPage.storage.logs.title",
    aliases: ["clear logs", "delete logs", "remove logs", "log size", "logs", "disk space"],
  }),
  row("storage.logs.problems", STORAGE, "settingsPage.storage.logs.problems.label", {
    descriptionKey: "settingsPage.storage.logs.problems.description",
    groupKey: "settingsPage.storage.logs.title",
    aliases: ["errors", "warnings", "what went wrong", "recent errors", "logs", "diagnostics"],
  }),
  row("storage.logs.diagnostics", STORAGE, "settingsPage.diagnostics.copy.label", {
    descriptionKey: "settingsPage.diagnostics.copy.description",
    groupKey: "settingsPage.storage.logs.title",
    aliases: ["copy diagnostics", "diagnostics", "bug report", "support info", "logs"],
  }),
  row("storage.database", STORAGE, "settingsPage.storage.database.title", {
    descriptionKey: "settingsPage.storage.database.description",
    aliases: [
      "database",
      "history database",
      "sqlite",
      "transcriptions.db",
      "where are my files",
      "folder",
    ],
  }),
  row("storage.settings", STORAGE, "settingsPage.storage.items.settings.label", {
    descriptionKey: "settingsPage.storage.items.settings.description",
    groupKey: "settingsPage.storage.everythingElse.title",
    aliases: ["settings file", "local storage", ".env", "where are my settings", "folder"],
  }),
  row("storage.secrets", STORAGE, "settingsPage.storage.items.secrets.label", {
    descriptionKey: "settingsPage.storage.items.secrets.description",
    groupKey: "settingsPage.storage.everythingElse.title",
    aliases: ["api keys", "keys", "secure keys", "credentials", "where are my keys"],
  }),
  row("storage.models", STORAGE, "settingsPage.storage.items.models.label", {
    descriptionKey: "settingsPage.storage.items.models.description",
    groupKey: "settingsPage.storage.everythingElse.title",
    aliases: [
      "models folder",
      "model size",
      "downloaded models",
      "where are my models",
      "disk space",
      "folder",
    ],
  }),
  // Keeps its id from when the model cache row was on System.
  row("system.data.modelCache", STORAGE, "settingsPage.storage.actions.removeModels", {
    groupKey: "settingsPage.storage.items.models.label",
    aliases: [
      "model cache",
      "delete models",
      "remove models",
      "clear cache",
      "disk space",
      "downloaded models",
      "storage",
    ],
    aliasKeys: ["settingsPage.developer.modelCache"],
  }),
  row("storage.searchIndex", STORAGE, "settingsPage.storage.items.searchIndex.label", {
    descriptionKey: "settingsPage.storage.items.searchIndex.description",
    groupKey: "settingsPage.storage.everythingElse.title",
    aliases: ["search index", "qdrant", "vector index", "note search", "cache", "disk space"],
  }),
  row("storage.appCache", STORAGE, "settingsPage.storage.items.appCache.label", {
    descriptionKey: "settingsPage.storage.items.appCache.description",
    groupKey: "settingsPage.storage.everythingElse.title",
    aliases: ["cache", "clear cache", "app cache", "gpu cache", "browser cache", "disk space"],
  }),
  row("storage.cliBridge", STORAGE, "settingsPage.storage.items.cliBridge.label", {
    descriptionKey: "settingsPage.storage.items.cliBridge.description",
    groupKey: "settingsPage.storage.everythingElse.title",
    aliases: ["cli", "command line", "cli bridge", "token", "terminal"],
  }),

  // ── Backups ──────────────────────────────────────────────────────────────
  page("page.backups", "backups", {
    aliases: ["backup", "backups", "export", "copy my data", "disaster recovery", "zip", "archive"],
  }),
  row("backups.status", BACKUPS, "settingsPage.backups.status.title", {
    aliases: ["last backup", "backup history", "recent backups", "when did i back up"],
  }),
  row("backups.now", BACKUPS, "settingsPage.backups.now.title", {
    descriptionKey: "settingsPage.backups.now.description",
    aliases: ["back up now", "create backup", "export data", "export everything", "backup zip"],
  }),
  row("backups.categories", BACKUPS, "settingsPage.backups.categories.title", {
    groupKey: "settingsPage.backups.now.title",
    aliases: ["what to back up", "include recordings", "include logs", "backup settings"],
  }),
  // The field shows once API keys are ticked; until then search lands on the list.
  row("backups.passphrase", BACKUPS, "settingsPage.backups.passphrase.label", {
    descriptionKey: "settingsPage.backups.passphrase.help",
    groupKey: "settingsPage.backups.now.title",
    fallbackAnchor: "backups.categories",
    aliases: ["back up api keys", "export api keys", "backup password", "keys passphrase"],
  }),
  row("backups.destination", BACKUPS, "settingsPage.backups.destination.label", {
    descriptionKey: "settingsPage.backups.destination.description",
    groupKey: "settingsPage.backups.now.title",
    aliases: ["backup folder", "backup location", "external drive", "where are my backups"],
  }),
  // The nightly backup. Its rows show only where it can be scheduled (an installed Windows app);
  // elsewhere search lands on the card, which says why.
  row("backups.nightly", BACKUPS, "settingsPage.backups.nightly.title", {
    descriptionKey: "settingsPage.backups.nightly.description",
    aliases: [
      "nightly backup",
      "scheduled backup",
      "automatic backup",
      "backup schedule",
      "task scheduler",
      "back up every night",
    ],
  }),
  row("backups.nightly.days", BACKUPS, "settingsPage.backups.nightly.days.label", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["backup days", "weekdays", "every day"],
  }),
  row("backups.nightly.time", BACKUPS, "settingsPage.backups.nightly.time.label", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["backup time", "when to back up", "2 am"],
  }),
  row("backups.nightly.categories", BACKUPS, "settingsPage.backups.categories.title", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["nightly backup contents", "what the nightly backup includes"],
  }),
  row("backups.nightly.destination", BACKUPS, "settingsPage.backups.destination.label", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["nightly backup folder", "scheduled backup location"],
  }),
  row("backups.nightly.keep", BACKUPS, "settingsPage.backups.nightly.keep.label", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["retention", "how many backups", "old backups", "delete old backups", "keep backups"],
  }),
  row("backups.nightly.cap", BACKUPS, "settingsPage.backups.nightly.cap.label", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["size cap", "size limit", "backup size", "gigabytes", "gb limit"],
  }),
  row("backups.nightly.task", BACKUPS, "settingsPage.backups.nightly.task.label", {
    groupKey: "settingsPage.backups.nightly.title",
    fallbackAnchor: "backups.nightly",
    aliases: ["windows task", "scheduled task", "backup overdue", "backup failed"],
  }),
  row("backups.verify", BACKUPS, "settingsPage.backups.verify.title", {
    descriptionKey: "settingsPage.backups.verify.description",
    aliases: ["verify backup", "check backup", "is my backup ok", "corrupt backup"],
  }),
  row("backups.commandLine", BACKUPS, "settingsPage.backups.commandLine.title", {
    descriptionKey: "settingsPage.backups.commandLine.description",
    aliases: ["openwhispr-data", "cli", "command line backup", "script backup", "task scheduler"],
  }),

  // ── Processes & resources ────────────────────────────────────────────────
  page("page.processes", "processes", {
    aliases: [
      "processes",
      "task manager",
      "performance",
      "resources",
      "memory",
      "ram",
      "cpu",
      "gpu",
    ],
  }),
  row("data.processes.summary", PROCESSES, "settingsPage.processes.summaryTitle", {
    aliases: [
      "memory",
      "memory usage",
      "ram",
      "cpu",
      "cpu usage",
      "gpu",
      "graphics",
      "graphics memory",
      "vram",
      "performance",
    ],
  }),
  row("data.processes.table", PROCESSES, "settingsPage.processes.table.title", {
    aliases: [
      "processes",
      "task manager",
      "process explorer",
      "handles",
      "gdi",
      "gdi objects",
      "user objects",
      "threads",
      "private bytes",
      "working set",
      "committed",
      "pid",
      "why so many processes",
    ],
  }),
  row("data.processes.lastRecording", PROCESSES, "settingsPage.processes.lastRecording.title", {
    descriptionKey: "settingsPage.processes.lastRecording.aside",
    aliases: ["recording cost", "cpu while recording", "gpu while recording", "performance"],
  }),
  row("data.processes.history", PROCESSES, "settingsPage.processes.history.title", {
    groupKey: "settingsNav.pages.processes.title",
    aliases: [
      "memory history",
      "memory over time",
      "memory leak",
      "leak",
      "cpu history",
      "graphics history",
    ],
  }),
  row("data.processes.copy", PROCESSES, "settingsPage.processes.footnote.copy", {
    groupKey: "settingsPage.processes.table.title",
    aliases: ["copy processes", "process list", "processes as text"],
  }),

  // ── System ───────────────────────────────────────────────────────────────
  page("page.system", "system", {
    aliases: ["system", "about", "advanced"],
  }),
  row("system.updates.version", SYSTEM, "settingsPage.general.build.version", {
    groupKey: "settingsPage.general.build.title",
    aliases: [
      "version",
      "about",
      "build",
      "build time",
      "built",
      "commit",
      "installed",
      "install location",
      "running since",
      "uptime",
      "electron",
      "chromium",
      "copy build info",
    ],
    aliasKeys: [
      "settingsPage.general.build.title",
      "settingsPage.general.updates.currentVersion",
      "settingsPage.general.build.built",
      "settingsPage.general.build.commit",
      "settingsPage.general.build.runningSince",
      "settingsPage.general.build.installedAt",
      "settingsPage.general.build.copyLabel",
    ],
  }),
  row("system.updates.auto", SYSTEM, "settingsPage.general.updates.automaticUpdates", {
    descriptionKey: "settingsPage.general.updates.automaticUpdatesDescription",
    groupKey: "settingsPage.general.updates.title",
    aliases: ["auto update", "updates", "upgrade app"],
  }),
  row("system.updates.check", SYSTEM, "settingsPage.general.updates.checkForUpdates", {
    groupKey: "settingsPage.general.updates.title",
    aliases: ["update", "new version", "upgrade app"],
  }),
  row("system.diagnostics", SYSTEM, "settingsPage.diagnostics.title", {
    groupKey: "settingsPage.diagnostics.title",
    aliases: [
      "diagnostics",
      "logs",
      "logging",
      "debug",
      "copy diagnostics",
      "bug report",
      "log size",
      "problems",
    ],
    aliasKeys: ["settingsPage.diagnostics.copy.label", "settingsPage.diagnostics.manage"],
    summary: true,
  }),
  // Sums up Processes & resources and links there.
  row("system.diagnostics.processes", SYSTEM, "settingsPage.diagnostics.processes.label", {
    groupKey: "settingsPage.diagnostics.title",
    aliases: ["processes", "memory", "task manager"],
    aliasKeys: ["settingsPage.diagnostics.processes.open"],
    summary: true,
  }),
  // Shown only while Chromium draws on the CPU; otherwise search lands on Diagnostics.
  row("system.diagnostics.graphics", SYSTEM, "settingsPage.diagnostics.graphics.label", {
    descriptionKey: "settingsPage.diagnostics.graphics.description",
    groupKey: "settingsPage.diagnostics.title",
    fallbackAnchor: "system.diagnostics",
    aliases: [
      "graphics",
      "gpu",
      "graphics card",
      "hardware acceleration",
      "software rendering",
      "stutter",
      "lag",
      "choppy animations",
      "restart",
    ],
    aliasKeys: ["settingsPage.diagnostics.graphics.restart"],
  }),
  row("system.data.reset", SYSTEM, "settingsPage.developer.resetAppData", {
    descriptionKey: "settingsPage.developer.resetAppDataDescription",
    groupKey: "settingsPage.developer.dataManagementTitle",
    aliases: ["factory reset", "wipe", "clear data", "start over", "uninstall"],
  }),

  // ── Elsewhere in the app ─────────────────────────────────────────────────
  {
    id: "elsewhere.dictionary",
    kind: "elsewhere",
    elsewhere: { view: "dictionary" },
    titleKey: "sidebar.dictionary",
    descriptionKey: "settingsSearch.elsewhere.dictionary",
    aliases: ["glossary", "snippets", "vocabulary", "custom words", "replacements", "jargon"],
    aliasKeys: ["dictionary.tabSnippets", "dictionary.tabGlossary"],
  },
  ...(
    [
      ["calendars", ["calendar", "google calendar", "outlook", "meetings"], false],
      ["connectors", ["gmail", "email", "drafts", "connectors"], true],
      // The assistant's Skills library (#2824): local files, so it stays while Cloud is off.
      ["skills", ["skills", "skill library", "assistant skills", "playbook"], false],
      ["api", ["api key", "developer", "rest api"], true],
      ["mcp", ["mcp", "claude desktop", "model context protocol"], true],
      ["cli", ["terminal", "command line", "cli", "shell"], false],
    ] as const
  ).map(([section, aliases, needsCloud]): SettingDescriptor => ({
    id: `elsewhere.integrations.${section}`,
    kind: "elsewhere",
    elsewhere: { view: "integrations", integrationsSection: section },
    titleKey: `integrations.nav.sections.${section}`,
    descriptionKey: "settingsSearch.elsewhere.integrations",
    aliases: ["integrations", ...aliases],
    available: needsCloud ? cloudOn : undefined,
  })),
];

const BY_ID = new Map(SETTINGS_SEARCH_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]));

export function findSettingDescriptor(
  id: string | undefined | null
): SettingDescriptor | undefined {
  return id ? BY_ID.get(id) : undefined;
}

/** Where a setting id lives in Settings; undefined for unknown ids and app pages. */
export function locateSetting(id: string): SettingsLocation | undefined {
  return findSettingDescriptor(id)?.location;
}

/** True when it can be opened now; otherwise why not (or null: not listed). */
export function settingAvailability(
  descriptor: SettingDescriptor,
  ctx: SettingsSearchContext
): SettingAvailability {
  return descriptor.available ? descriptor.available(ctx) : true;
}
