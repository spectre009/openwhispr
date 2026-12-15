const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  classifyLocalStorageKey,
  classifyEnvKey,
  pickPortableSettings,
  isPortableLocalStorageKey,
  _lists,
} = require("../../../src/helpers/backup/settingsCatalog");
const { BYOK_API_KEYS } = require("../../../src/config/secretKeys");

const SRC = path.join(__dirname, "..", "..", "..", "src");

// Keys the source names literally: localStorage calls, settingsStore's read helpers, and
// `const …KEY… = "…"` constants in files that use localStorage. Keys built at run time
// (`promptLibrary.<kind>`, pair tables) are covered by the catalog's prefixes and lists.
function scanSourceKeys() {
  const literal = [
    /localStorage\.(?:get|set|remove)Item\(\s*["'`]([^"'`$]+)["'`]/g,
    /\bread(?:String|Boolean|Number|StringArray|LocalProvider|ModelMemory)\(\s*["']([^"']+)["']/g,
  ];
  const constant =
    /\bconst\s+[A-Z][A-Z0-9_]*(?:KEY|STORAGE)[A-Z0-9_]*\s*=\s*["']([A-Za-z_][\w.:-]{0,80})["']/g;
  const keys = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["locales", "node_modules", "dist"].includes(entry.name)) walk(full);
        continue;
      }
      if (!/\.(js|jsx|ts|tsx|cjs|mjs)$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, "utf8");
      const patterns = text.includes("localStorage") ? [...literal, constant] : literal;
      for (const re of patterns) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text))) {
          // i18n keys that happen to sit in a KEY constant aren't settings.
          if (/^(hooks|settingsPage|notes|models)\./.test(m[1])) continue;
          if (!keys.has(m[1])) keys.set(m[1], path.relative(SRC, full));
        }
      }
    }
  };
  walk(SRC);
  return keys;
}

// environment.js requires electron, so its key lists are read from its text.
function envKeyLists() {
  const text = fs.readFileSync(path.join(SRC, "helpers", "environment.js"), "utf8");
  const block = (name) => {
    const m = text.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`));
    assert.ok(m, `${name} found in environment.js`);
    return [...m[1].matchAll(/^\s*"([A-Z0-9_]+)"/gm)].map((x) => x[1]);
  };
  const secretKeys = [...BYOK_API_KEYS.map((k) => k.env), ...block("SECRET_KEYS")];
  const persisted = [...new Set([...secretKeys, ...block("LOG_SETTING_KEYS"), ...block("PERSISTED_KEYS")])];
  return { secretKeys, persisted };
}

test("every settings key the source names is classified", () => {
  const keys = scanSourceKeys();
  assert.ok(keys.size > 200, `scan found ${keys.size} keys`);
  const unknown = [...keys]
    .filter(([key]) => classifyLocalStorageKey(key) === "unknown")
    .map(([key, file]) => `${key} (${file})`);
  assert.deepEqual(unknown, [], "add these to settingsCatalog.js");
});

test("migration markers travel with the settings they describe", () => {
  for (const key of [
    "_providerSettingsMigrated",
    "_llmScopeKeysMigrated",
    "_retiredGroqModelsMigrated2",
    "_dictationAgentSeeded",
    "uploadTranscriptionMigrated",
    "meetingFollowsTranscription",
    "reasoningMode",
  ]) {
    assert.equal(classifyLocalStorageKey(key), "portable", key);
  }
});

test("prompt libraries are portable, sync and account state never is", () => {
  assert.equal(classifyLocalStorageKey("promptLibrary.cleanup"), "portable");
  assert.equal(classifyLocalStorageKey("customPrompt.translate"), "portable");
  for (const key of [
    "lastSyncedAt",
    "lastSyncedAt.byAccount.abc",
    "syncCursors.notes",
    "noteFeedReplay.v1",
    "openwhispr:accountScopeUserId",
    "isSignedIn",
  ]) {
    assert.equal(classifyLocalStorageKey(key), "session", key);
  }
  assert.equal(classifyLocalStorageKey("selectedMicDeviceId"), "device");
});

test("anything that names a credential is a secret, whatever list it is on", () => {
  for (const key of ["openaiApiKey", "cleanupCustomApiKey", "customReasoningApiKey", "authToken"]) {
    assert.equal(classifyLocalStorageKey(key), "secret", key);
  }
  for (const list of [_lists.PORTABLE, _lists.MIGRATION]) {
    for (const key of list) assert.notEqual(classifyLocalStorageKey(key), "secret", key);
  }
});

test("every persisted .env key is classified and no secret is portable", () => {
  const { secretKeys, persisted } = envKeyLists();
  assert.ok(secretKeys.includes("GITHUB_COPILOT_TOKEN"));
  assert.ok(secretKeys.includes("OPENAI_API_KEY"));
  for (const key of persisted) {
    const cls = classifyEnvKey(key, secretKeys);
    assert.notEqual(cls, "unknown", `${key}: add it to settingsCatalog.js`);
    if (secretKeys.includes(key)) assert.equal(cls, "secret", key);
  }
  assert.equal(classifyEnvKey("GITHUB_COPILOT_LOGIN", secretKeys), "keys");
  assert.equal(classifyEnvKey("BACKUP_DESTINATION", secretKeys), "device");
  // A secret named in neither list is still caught by its name.
  assert.equal(classifyEnvKey("SOME_NEW_API_KEY", []), "secret");
});

test("pickPortableSettings keeps portable values and names unknown keys", () => {
  const { settings, excluded, unknown } = pickPortableSettings({
    localStorage: {
      theme: "dark",
      "promptLibrary.cleanup": "{}",
      _promptsMigrated: "1",
      openaiApiKey: "sk-should-not-travel",
      selectedMicDeviceId: "abc",
      lastSyncedAt: "2026",
      brandNewSetting: "x",
      notAString: 5,
    },
    env: {
      UI_LANGUAGE: "en",
      OPENAI_API_KEY: "sk-nope",
      GITHUB_COPILOT_LOGIN: "octo",
      WHISPER_THREADS: "8",
      MYSTERY: "1",
    },
    secretKeys: ["OPENAI_API_KEY"],
  });
  assert.deepEqual(settings, {
    localStorage: { theme: "dark", "promptLibrary.cleanup": "{}", _promptsMigrated: "1" },
    env: { UI_LANGUAGE: "en" },
  });
  assert.deepEqual(excluded, { device: 2, session: 1, secret: 2, keys: 1, unknown: 2 });
  assert.deepEqual(unknown, ["env:MYSTERY", "localStorage:brandNewSetting"]);
  assert.ok(!JSON.stringify(settings).includes("sk-"));
});

test("the reader window's filter matches the classifier", () => {
  assert.equal(isPortableLocalStorageKey("theme"), true);
  assert.equal(isPortableLocalStorageKey("openaiApiKey"), false);
  assert.equal(isPortableLocalStorageKey("brandNewSetting"), false);
});
