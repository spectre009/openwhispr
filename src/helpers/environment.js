const path = require("path");
const fs = require("fs");
const fsPromises = require("fs/promises");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { normalizeUiLanguage } = require("./i18nMain");
const secretCrypto = require("./secretCrypto");
const { BYOK_API_KEYS } = require("../config/secretKeys");
const { normalizeFloatingIconDisplay, normalizePanelPosition } = require("./floatingIconPlacement");
const { ENV_KEYS: BACKUP_SCHEDULE_ENV_KEYS } = require("./backup/schedule");

const SECRET_KEYS = [
  ...BYOK_API_KEYS.map((k) => k.env),
  "CORTI_CLIENT_ID",
  "CORTI_CLIENT_SECRET",
  "CUSTOM_TRANSCRIPTION_API_KEY",
  "CUSTOM_CLEANUP_API_KEY",
  // The custom connection's key (AI Connections). Main copies it into the
  // feature slots above; the renderer only ever shows it masked.
  "CUSTOM_CONNECTION_API_KEY",
  "BEDROCK_ACCESS_KEY_ID",
  "BEDROCK_SECRET_ACCESS_KEY",
  "BEDROCK_SESSION_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "VERTEX_API_KEY",
  // The GitHub Copilot sign-in. Main-only: no get IPC returns it.
  "GITHUB_COPILOT_TOKEN",
];

const SECRET_KEY_SET = new Set(SECRET_KEYS);

// Settings › Storage › Logs (saveLogSettings).
const LOG_SETTING_KEYS = [
  "OPENWHISPR_LOG_LEVEL",
  "OPENWHISPR_LOG_RETENTION_DAYS",
  "OPENWHISPR_LOG_TEXT",
];

const PERSISTED_KEYS = [
  ...SECRET_KEYS,
  "LOCAL_TRANSCRIPTION_PROVIDER",
  "PARAKEET_MODEL",
  "DICTATION_LANGUAGE",
  "LOCAL_WHISPER_MODEL",
  "CLEANUP_PROVIDER",
  "LOCAL_CLEANUP_MODEL",
  "DICTATION_AGENT_PROVIDER",
  "LOCAL_DICTATION_AGENT_MODEL",
  "LLAMA_GPU_BACKEND",
  "LLAMA_VULKAN_ENABLED",
  "DICTATION_KEY",
  // Style hotkeys (Stage 4): a JSON map of hotkey -> dictation style id, read
  // at boot before any window exists (helpers/styleHotkeys.js).
  "DICTATION_STYLE_KEYS",
  "VOICE_AGENT_KEY",
  "TRANSLATION_KEY",
  "MEETING_KEY",
  // "Review last dictation" (History view): a tap slot, no default.
  "REVIEW_KEY",
  "ACTIVATION_MODE",
  "FLOATING_ICON_AUTO_HIDE",
  "PANEL_START_POSITION",
  "FLOATING_ICON_DISPLAY",
  "FLOATING_ICON_DISPLAY_LABEL",
  "START_MINIMIZED",
  "UI_LANGUAGE",
  "WHISPER_CUDA_ENABLED",
  "WHISPER_VULKAN_ENABLED",
  "WHISPER_VULKAN_DEVICE",
  "WHISPER_GPU_FAILED",
  "WHISPER_GPU_FAILED_REASON_CUDA",
  "WHISPER_GPU_FAILED_REASON_VULKAN",
  "WHISPER_THREADS",
  "TRANSCRIPTION_GPU_UUID",
  "INTELLIGENCE_GPU_UUID",
  "BEDROCK_REGION",
  "BEDROCK_PROFILE",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
  "VERTEX_PROJECT",
  "VERTEX_LOCATION",
  "OPENWHISPR_CLOUD_DISABLED",
  "GITHUB_COPILOT_LOGIN",
  // Debug logging (debugLogger.js, Settings › Storage › Logs): the level (off,
  // warn or debug), how many days logs are kept, and whether they may include
  // dictated text. Persisted so a full rewrite of .env keeps them.
  ...LOG_SETTING_KEYS,
  // "bundled" turns off model catalog updates (Settings privacy toggle, or managed installs)
  "OPENWHISPR_MODEL_REGISTRY_MODE",
  // Settings › Data › Backups: the folder backups go to (this computer's, never backed up).
  "BACKUP_DESTINATION",
  // The nightly backup's schedule, retention and set (backup/schedule.js ENV_KEYS).
  ...Object.values(BACKUP_SCHEDULE_ENV_KEYS),
];

// Module-level so writes are serialized across all instances — hotkeyManager
// creates its own EnvironmentManager alongside the main.js singleton.
let envWriteQueue = Promise.resolve();

// Told the names (never the values) of secrets whose value changed: a save, a
// copy main made, a removal, a Copilot sign-in or sign-out, Reset app data
// (`{ all: true }`). Module-level for the same reason as the write queue.
// Connection checks (connectionChecks.js) fence their results by it.
const secretListeners = new Set();

function onSecretChanged(listener) {
  secretListeners.add(listener);
  return () => secretListeners.delete(listener);
}

function notifySecretChanged(change) {
  for (const listener of secretListeners) {
    try {
      listener(change);
    } catch {
      // A failing listener must not stop a save or the other listeners.
    }
  }
}

class EnvironmentManager {
  constructor() {
    this.loadEnvironmentVariables();
  }

  loadEnvironmentVariables() {
    // App config (.env in userData) takes precedence over system env vars,
    // so keys saved by the user in Settings always win.
    const userDataEnv = path.join(app.getPath("userData"), ".env");
    try {
      if (fs.existsSync(userDataEnv)) {
        require("dotenv").config({ path: userDataEnv, override: true, quiet: true });
      }
    } catch {}

    const fallbackPaths = [
      path.join(__dirname, "..", "..", ".env"), // Development
      path.join(process.resourcesPath, ".env"),
      path.join(process.resourcesPath, "app.asar.unpacked", ".env"),
      path.join(process.resourcesPath, "app", ".env"), // Legacy
    ];

    for (const envPath of fallbackPaths) {
      try {
        if (fs.existsSync(envPath)) {
          require("dotenv").config({ path: envPath, quiet: true });
        }
      } catch {}
    }
  }

  // Encryption initializes lazily. Probing it eagerly would touch the macOS
  // Keychain before any window is visible. Migration and _loadAllSecrets are
  // both no-ops on fresh installs, so neither path triggers Keychain until
  // the user actually saves their first secret.
  async init() {
    if (!fs.existsSync(this._getMigrationSentinelPath())) {
      await this._migrateToSecureStorage();
    }
    await this._loadAllSecrets();
  }

  _getMigrationSentinelPath() {
    return path.join(this._getSecureKeysDir(), ".migrated");
  }

  _encryptionAvailable() {
    try {
      return secretCrypto.isAvailable();
    } catch {
      return false;
    }
  }

  _getSecureKeysDir() {
    return path.join(app.getPath("userData"), "secure-keys");
  }

  _getSecretFilePath(envVarName) {
    return path.join(this._getSecureKeysDir(), `${envVarName}.enc`);
  }

  async _loadAllSecrets() {
    await Promise.all(SECRET_KEYS.map((name) => this._loadSecretKey(name)));
  }

  async _loadSecretKey(envVarName) {
    const filePath = this._getSecretFilePath(envVarName);
    try {
      const buffer = await fsPromises.readFile(filePath);
      const { value, needsReencrypt } = secretCrypto.decrypt(buffer);
      process.env[envVarName] = value;
      if (needsReencrypt) await this._saveSecretKey(envVarName, value);
    } catch (error) {
      if (error.code === "ENOENT") return;
      debugLogger.error(
        "Failed to decrypt secret — user must re-enter",
        { key: envVarName, code: error.code, error: error.message },
        "environment"
      );
    }
  }

  async _saveSecretKey(envVarName, value) {
    if (!value) {
      await this._deleteSecretKey(envVarName);
      return;
    }

    process.env[envVarName] = value;

    const dir = this._getSecureKeysDir();
    await fsPromises.mkdir(dir, { recursive: true });

    const filePath = this._getSecretFilePath(envVarName);
    const tmpPath = `${filePath}.tmp`;
    const encrypted = secretCrypto.encrypt(value);

    await fsPromises.writeFile(tmpPath, encrypted);
    await fsPromises.rename(tmpPath, filePath);
  }

  async _deleteSecretKey(envVarName) {
    delete process.env[envVarName];
    try {
      await fsPromises.unlink(this._getSecretFilePath(envVarName));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async _migrateToSecureStorage() {
    const dir = this._getSecureKeysDir();
    await fsPromises.mkdir(dir, { recursive: true });

    // Adopt renamed key so the value survives migration. Old releases stored
    // it under CUSTOM_REASONING_API_KEY; new code only encrypts CUSTOM_CLEANUP_API_KEY.
    if (process.env.CUSTOM_REASONING_API_KEY && !process.env.CUSTOM_CLEANUP_API_KEY) {
      process.env.CUSTOM_CLEANUP_API_KEY = process.env.CUSTOM_REASONING_API_KEY;
    }
    delete process.env.CUSTOM_REASONING_API_KEY;

    const migrated = [];
    try {
      for (const name of SECRET_KEYS) {
        const value = process.env[name];
        if (!value) continue;
        await this._saveSecretKey(name, value);
        // Round-trip verify before stripping plaintext .env.
        const buffer = await fsPromises.readFile(this._getSecretFilePath(name));
        if (secretCrypto.decrypt(buffer).value !== value) {
          throw new Error(`round-trip verification failed for ${name}`);
        }
        migrated.push(name);
      }
    } catch (error) {
      debugLogger.error(
        "Secret migration aborted — plaintext .env preserved",
        { error: error.message, migrated },
        "environment"
      );
      return;
    }

    // Write sentinel before stripping plaintext from .env so a crash mid-rewrite is recoverable.
    await fsPromises.writeFile(this._getMigrationSentinelPath(), "");
    const envPath = path.join(app.getPath("userData"), ".env");
    if (fs.existsSync(envPath)) await this._writeEnvFileAtomic(envPath);
    debugLogger.info(
      "Migrated secrets to encrypted storage",
      { count: migrated.length },
      "environment"
    );
  }

  _writeEnvFileAtomic(envPath) {
    // Concurrent write+rename pairs share the same .env.tmp path, and the
    // loser's rename throws ENOENT (#903).
    envWriteQueue = envWriteQueue.catch(() => {}).then(() => this._writeEnvFile(envPath));
    return envWriteQueue;
  }

  async _writeEnvFile(envPath) {
    // Only strip plaintext secrets once migration has fully completed —
    // otherwise a partial-migration recovery can lose unencrypted secrets.
    const stripSecrets =
      this._encryptionAvailable() && fs.existsSync(this._getMigrationSentinelPath());
    let envContent = "# OpenWhispr Environment Variables\n";
    for (const key of PERSISTED_KEYS) {
      if (stripSecrets && SECRET_KEY_SET.has(key)) continue;
      if (process.env[key]) {
        envContent += `${key}=${process.env[key]}\n`;
      }
    }
    const tmpPath = `${envPath}.tmp`;
    await fsPromises.writeFile(tmpPath, envContent, "utf8");
    await fsPromises.rename(tmpPath, envPath);
  }

  _getKey(envVarName) {
    return process.env[envVarName] || "";
  }

  _saveKey(envVarName, key) {
    const secretChanged =
      SECRET_KEY_SET.has(envVarName) && (process.env[envVarName] || "") !== (key || "");
    try {
      return this._writeKey(envVarName, key);
    } finally {
      if (secretChanged) notifySecretChanged({ names: [envVarName] });
    }
  }

  _writeKey(envVarName, key) {
    if (SECRET_KEY_SET.has(envVarName) && this._encryptionAvailable()) {
      this._saveSecretKey(envVarName, key).catch((error) => {
        debugLogger.error(
          "Failed to persist encrypted secret",
          { key: envVarName, error: error.message },
          "environment"
        );
      });
    } else if (key) {
      process.env[envVarName] = key;
    } else {
      delete process.env[envVarName];
    }
    return { success: true };
  }

  getCortiClientId() {
    return this._getKey("CORTI_CLIENT_ID");
  }

  saveCortiClientId(key) {
    return this._saveKey("CORTI_CLIENT_ID", key);
  }

  getCortiClientSecret() {
    return this._getKey("CORTI_CLIENT_SECRET");
  }

  saveCortiClientSecret(key) {
    return this._saveKey("CORTI_CLIENT_SECRET", key);
  }

  getCustomTranscriptionKey() {
    return this._getKey("CUSTOM_TRANSCRIPTION_API_KEY");
  }

  saveCustomTranscriptionKey(key) {
    return this._saveKey("CUSTOM_TRANSCRIPTION_API_KEY", key);
  }

  getCleanupCustomKey() {
    // TODO: drop CUSTOM_REASONING_API_KEY fallback after 2 releases.
    return this._getKey("CUSTOM_CLEANUP_API_KEY") || this._getKey("CUSTOM_REASONING_API_KEY");
  }

  saveCleanupCustomKey(key) {
    delete process.env.CUSTOM_REASONING_API_KEY;
    return this._saveKey("CUSTOM_CLEANUP_API_KEY", key);
  }

  getCustomConnectionKey() {
    return this._getKey("CUSTOM_CONNECTION_API_KEY");
  }

  saveCustomConnectionKey(key) {
    return this._saveKey("CUSTOM_CONNECTION_API_KEY", key);
  }

  // Awaited, unlike _saveKey: resolves once the secret is on disk (encrypted,
  // or in .env where encryption is unavailable), so a copy main makes between
  // key slots survives a restart before any window is told about it.
  async persistSecret(envVarName, value) {
    if (!SECRET_KEY_SET.has(envVarName)) throw new Error("Not a secret key");
    const next = typeof value === "string" ? value : "";
    const changed = (process.env[envVarName] || "") !== next;
    if (envVarName === "CUSTOM_CLEANUP_API_KEY") delete process.env.CUSTOM_REASONING_API_KEY;
    try {
      if (this._encryptionAvailable()) {
        await this._saveSecretKey(envVarName, next);
      } else {
        if (next) process.env[envVarName] = next;
        else delete process.env[envVarName];
        await this.saveAllKeysToEnvFile();
      }
    } finally {
      if (changed) notifySecretChanged({ names: [envVarName] });
    }
    return { success: true };
  }

  // Enterprise providers — AWS Bedrock
  getBedrockRegion() {
    return this._getKey("BEDROCK_REGION");
  }
  saveBedrockRegion(value) {
    return this._saveKey("BEDROCK_REGION", value);
  }
  getBedrockProfile() {
    return this._getKey("BEDROCK_PROFILE");
  }
  saveBedrockProfile(value) {
    return this._saveKey("BEDROCK_PROFILE", value);
  }
  getBedrockAccessKeyId() {
    return this._getKey("BEDROCK_ACCESS_KEY_ID");
  }
  saveBedrockAccessKeyId(key) {
    return this._saveKey("BEDROCK_ACCESS_KEY_ID", key);
  }
  getBedrockSecretAccessKey() {
    return this._getKey("BEDROCK_SECRET_ACCESS_KEY");
  }
  saveBedrockSecretAccessKey(key) {
    return this._saveKey("BEDROCK_SECRET_ACCESS_KEY", key);
  }
  getBedrockSessionToken() {
    return this._getKey("BEDROCK_SESSION_TOKEN");
  }
  saveBedrockSessionToken(key) {
    return this._saveKey("BEDROCK_SESSION_TOKEN", key);
  }

  // Enterprise providers — Azure OpenAI
  getAzureEndpoint() {
    return this._getKey("AZURE_OPENAI_ENDPOINT");
  }
  saveAzureEndpoint(value) {
    return this._saveKey("AZURE_OPENAI_ENDPOINT", value);
  }
  getAzureApiKey() {
    return this._getKey("AZURE_OPENAI_API_KEY");
  }
  saveAzureApiKey(key) {
    return this._saveKey("AZURE_OPENAI_API_KEY", key);
  }
  getAzureDeployment() {
    return this._getKey("AZURE_OPENAI_DEPLOYMENT");
  }
  saveAzureDeployment(value) {
    return this._saveKey("AZURE_OPENAI_DEPLOYMENT", value);
  }
  getAzureApiVersion() {
    return this._getKey("AZURE_OPENAI_API_VERSION");
  }
  saveAzureApiVersion(value) {
    return this._saveKey("AZURE_OPENAI_API_VERSION", value);
  }

  // Enterprise providers — GCP Vertex AI
  getVertexProject() {
    return this._getKey("VERTEX_PROJECT");
  }
  saveVertexProject(value) {
    return this._saveKey("VERTEX_PROJECT", value);
  }
  getVertexLocation() {
    return this._getKey("VERTEX_LOCATION");
  }
  saveVertexLocation(value) {
    return this._saveKey("VERTEX_LOCATION", value);
  }
  getVertexApiKey() {
    return this._getKey("VERTEX_API_KEY");
  }
  saveVertexApiKey(key) {
    return this._saveKey("VERTEX_API_KEY", key);
  }

  getDictationKey() {
    return this._getKey("DICTATION_KEY");
  }

  saveDictationKey(key) {
    const result = this._saveKey("DICTATION_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getDictationStyleKeys() {
    return this._getKey("DICTATION_STYLE_KEYS");
  }

  // Awaited, like the cloud switch: a style key reported as saved must still be
  // bound after a restart, so a failed write surfaces to the caller.
  async saveDictationStyleKeys(value) {
    this._saveKey("DICTATION_STYLE_KEYS", typeof value === "string" ? value : "");
    await this.saveAllKeysToEnvFile();
    return { success: true };
  }

  getVoiceAgentKey() {
    const key = this._getKey("VOICE_AGENT_KEY");
    if (key) return key;
    // The chat-agent window is gone; its hotkey now opens the assistant by voice.
    const legacy = this._getKey("CHAT_AGENT_KEY");
    if (legacy) {
      this.saveVoiceAgentKey(legacy);
      delete process.env.CHAT_AGENT_KEY;
    }
    return legacy;
  }

  saveVoiceAgentKey(key) {
    const result = this._saveKey("VOICE_AGENT_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getTranslationKey() {
    return this._getKey("TRANSLATION_KEY");
  }

  saveTranslationKey(key) {
    const result = this._saveKey("TRANSLATION_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getMeetingKey() {
    return this._getKey("MEETING_KEY");
  }

  saveMeetingKey(key) {
    const result = this._saveKey("MEETING_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getReviewKey() {
    return this._getKey("REVIEW_KEY");
  }

  saveReviewKey(key) {
    const result = this._saveKey("REVIEW_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getActivationMode() {
    const mode = this._getKey("ACTIVATION_MODE");
    return mode === "push" ? "push" : "tap";
  }

  saveActivationMode(mode) {
    const validMode = mode === "push" ? "push" : "tap";
    const result = this._saveKey("ACTIVATION_MODE", validMode);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getFloatingIconAutoHide() {
    return this._getKey("FLOATING_ICON_AUTO_HIDE") === "true";
  }

  saveFloatingIconAutoHide(enabled) {
    const result = this._saveKey("FLOATING_ICON_AUTO_HIDE", String(enabled));
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getStartMinimized() {
    return this._getKey("START_MINIMIZED") === "true";
  }

  saveStartMinimized(enabled) {
    const result = this._saveKey("START_MINIMIZED", String(enabled));
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getOpenWhisprCloudDisabled() {
    return this._getKey("OPENWHISPR_CLOUD_DISABLED") === "true";
  }

  getBackupDestination() {
    return this._getKey("BACKUP_DESTINATION");
  }

  // Awaited: the nightly task (Stage 2) reads the folder from .env.
  async saveBackupDestination(folder) {
    this._saveKey("BACKUP_DESTINATION", folder || "");
    await this.saveAllKeysToEnvFile();
    return { success: true };
  }

  /** The nightly backup's keys, all at once; a failed write puts the previous values back. */
  async saveBackupSchedule(values) {
    const keys = Object.values(BACKUP_SCHEDULE_ENV_KEYS);
    const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const key of keys) this._saveKey(key, values[key] ?? "");
    try {
      await this.saveAllKeysToEnvFile();
    } catch (error) {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      throw error;
    }
    return { success: true };
  }

  // Unlike the other setters this awaits the write: a switch that reads "off"
  // must still be off after a restart, so a failed write has to surface.
  async saveOpenWhisprCloudDisabled(disabled) {
    this._saveKey("OPENWHISPR_CLOUD_DISABLED", disabled ? "true" : "");
    await this.saveAllKeysToEnvFile();
    return { success: true };
  }

  getGithubCopilotToken() {
    return this._getKey("GITHUB_COPILOT_TOKEN");
  }

  getGithubCopilotLogin() {
    return this._getKey("GITHUB_COPILOT_LOGIN");
  }

  // Awaited, like the cloud switch: a sign-in that reports success must
  // survive a restart. A failure is coded PERSIST_FAILED for copilotAuth.
  async saveGithubCopilotToken(token, login) {
    const changed = (process.env.GITHUB_COPILOT_TOKEN || "") !== (token || "");
    try {
      if (this._encryptionAvailable()) {
        await this._saveSecretKey("GITHUB_COPILOT_TOKEN", token);
      } else {
        process.env.GITHUB_COPILOT_TOKEN = token;
      }
      this._saveKey("GITHUB_COPILOT_LOGIN", typeof login === "string" ? login : "");
      await this.saveAllKeysToEnvFile();
    } catch (error) {
      throw Object.assign(new Error("Couldn't save the GitHub Copilot sign-in"), {
        code: "PERSIST_FAILED",
        cause: error,
      });
    } finally {
      if (changed) notifySecretChanged({ names: ["GITHUB_COPILOT_TOKEN"] });
    }
    return { success: true };
  }

  async clearGithubCopilotToken() {
    const changed = !!process.env.GITHUB_COPILOT_TOKEN;
    try {
      await this._deleteSecretKey("GITHUB_COPILOT_TOKEN");
      this._saveKey("GITHUB_COPILOT_LOGIN", "");
      await this.saveAllKeysToEnvFile();
    } finally {
      if (changed) notifySecretChanged({ names: ["GITHUB_COPILOT_TOKEN"] });
    }
    return { success: true };
  }

  // Storage › Logs, already validated (logPolicy.validateLogSettings). Awaited
  // like the cloud switch: what the page shows must still hold after a restart.
  // A failed write puts the session values back, so a change the page reported
  // as not saved never reaches .env with the next settings save.
  async saveLogSettings({ level, retentionDays, includeText } = {}) {
    const previous = LOG_SETTING_KEYS.map((key) => [key, process.env[key]]);
    if (level !== undefined) this._saveKey("OPENWHISPR_LOG_LEVEL", level);
    if (retentionDays !== undefined) {
      this._saveKey("OPENWHISPR_LOG_RETENTION_DAYS", String(retentionDays));
    }
    if (includeText !== undefined) this._saveKey("OPENWHISPR_LOG_TEXT", includeText ? "true" : "");
    try {
      await this.saveAllKeysToEnvFile();
    } catch (error) {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      throw error;
    }
    return { success: true };
  }

  getPanelStartPosition() {
    return normalizePanelPosition(this._getKey("PANEL_START_POSITION"));
  }

  savePanelStartPosition(position) {
    const result = this._saveKey("PANEL_START_POSITION", normalizePanelPosition(position));
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getFloatingIconDisplay() {
    return {
      display: normalizeFloatingIconDisplay(this._getKey("FLOATING_ICON_DISPLAY")),
      label: this._getKey("FLOATING_ICON_DISPLAY_LABEL") || "",
    };
  }

  saveFloatingIconDisplay(display, label) {
    this._saveKey("FLOATING_ICON_DISPLAY", normalizeFloatingIconDisplay(display));
    // .env values are written unquoted: keep the monitor name to characters
    // dotenv reads back verbatim.
    const safeLabel = typeof label === "string" ? label.replace(/[\r\n#"'`]/g, "").trim() : "";
    const result = this._saveKey("FLOATING_ICON_DISPLAY_LABEL", safeLabel);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getUiLanguage(fallbackLanguage = "") {
    const language = this._getKey("UI_LANGUAGE") || fallbackLanguage;
    return language ? normalizeUiLanguage(language) : "";
  }

  saveUiLanguage(language) {
    const normalized = normalizeUiLanguage(language);
    const result = this._saveKey("UI_LANGUAGE", normalized);
    this.saveAllKeysToEnvFile().catch(() => {});
    return { ...result, language: normalized };
  }

  async saveAllKeysToEnvFile() {
    const envPath = path.join(app.getPath("userData"), ".env");
    await this._writeEnvFileAtomic(envPath);
    require("dotenv").config({ path: envPath, quiet: true });
    return { success: true, path: envPath };
  }

  // Off keeps the app on its bundled model catalog: no cached update, no network check.
  saveModelRegistryUpdates(enabled) {
    if (enabled) {
      delete process.env.OPENWHISPR_MODEL_REGISTRY_MODE;
      return this.removeKeyFromEnvFile("OPENWHISPR_MODEL_REGISTRY_MODE");
    }
    process.env.OPENWHISPR_MODEL_REGISTRY_MODE = "bundled";
    return this._writeEnvFileAtomic(path.join(app.getPath("userData"), ".env"));
  }

  async clearAllPersistedData() {
    for (const envVarName of PERSISTED_KEYS) {
      delete process.env[envVarName];
    }
    delete process.env.CUSTOM_REASONING_API_KEY;

    try {
      await Promise.all([
        fsPromises.rm(path.join(app.getPath("userData"), ".env"), { force: true }),
        fsPromises.rm(this._getSecureKeysDir(), { recursive: true, force: true }),
      ]);
    } finally {
      notifySecretChanged({ names: [...SECRET_KEYS], all: true });
    }
    return { success: true };
  }

  // Removes a single key's line from .env, preserving every other line
  // verbatim. saveAllKeysToEnvFile() would instead regenerate the file from
  // PERSISTED_KEYS, dropping hand-added lines and materializing session/shell
  // env values into the file.
  removeKeyFromEnvFile(key) {
    const envPath = path.join(app.getPath("userData"), ".env");
    envWriteQueue = envWriteQueue.catch(() => {}).then(() => this._removeKeyLine(envPath, key));
    return envWriteQueue;
  }

  async _removeKeyLine(envPath, key) {
    let content;
    try {
      content = await fsPromises.readFile(envPath, "utf8");
    } catch {
      return; // No .env — nothing to remove.
    }
    const keyLine = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    const lines = content.split("\n");
    const kept = lines.filter((line) => !keyLine.test(line));
    if (kept.length === lines.length) return;
    const tmpPath = `${envPath}.tmp`;
    await fsPromises.writeFile(tmpPath, kept.join("\n"), "utf8");
    await fsPromises.rename(tmpPath, envPath);
  }
}

// Generate the uniform BYOK key accessors (getOpenAIKey/saveOpenAIKey/…) from
// the shared manifest so each provider is defined in exactly one place.
for (const k of BYOK_API_KEYS) {
  EnvironmentManager.prototype[k.get] = function () {
    return this._getKey(k.env);
  };
  EnvironmentManager.prototype[k.save] = function (key) {
    return this._saveKey(k.env, key);
  };
}

module.exports = EnvironmentManager;
// The names of secrets (backups seal them into their keys bundle).
module.exports.SECRET_KEYS = SECRET_KEYS;
// The .env keys in the order the app writes them (a restore writes the same file).
module.exports.PERSISTED_KEYS = PERSISTED_KEYS;
// Static, so callers that only hold the class (connectionChecksIpc) can listen.
module.exports.onSecretChanged = onSecretChanged;
