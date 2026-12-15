const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer } = require("../lib/rendererTestHarness");

const repoRoot = path.join(__dirname, "../..");

function source(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function componentFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) return componentFiles(absolutePath);
    return /\.(?:tsx|jsx)$/.test(entry.name) ? [absolutePath] : [];
  });
}

// AutoGrowTextarea is a shared textarea too: it passes `dir` through to Textarea
// (or to a bare <textarea> when unstyled), so its consumers are classified here.
const FIELD_PRIMITIVES = new Set([
  "src/components/ui/input.tsx",
  "src/components/ui/textarea.tsx",
  "src/components/ui/AutoGrowTextarea.tsx",
]);

function sharedFieldInventory() {
  return componentFiles(path.join(repoRoot, "src/components")).flatMap((absolutePath) => {
    const file = path.relative(repoRoot, absolutePath).split(path.sep).join("/");
    if (FIELD_PRIMITIVES.has(file)) return [];

    const text = fs.readFileSync(absolutePath, "utf8");
    return [...text.matchAll(/<(Input|Textarea|AutoGrowTextarea)\b[\s\S]*?\/>/g)].map((match) => ({
      file,
      direction: match[0].match(/\bdir="([^"]+)"/)?.[1] ?? "inherit",
    }));
  });
}

function nativeFieldInventory() {
  return componentFiles(path.join(repoRoot, "src/components")).flatMap((absolutePath) => {
    const file = path.relative(repoRoot, absolutePath).split(path.sep).join("/");
    if (FIELD_PRIMITIVES.has(file)) return [];

    const text = fs.readFileSync(absolutePath, "utf8");
    return [...text.matchAll(/<(input|textarea)\b[\s\S]*?\/>/g)].map((match) => ({
      file,
      direction: match[0].match(/\bdir="([^"]+)"/)?.[1] ?? "inherit",
    }));
  });
}

function inventoryByFile(inventory) {
  return inventory.reduce((result, field) => {
    (result[field.file] ??= []).push(field.direction);
    return result;
  }, {});
}

// This is the review record, not just a total. Source order distinguishes
// multiple fields in the same component and makes any new or reclassified
// consumer require an explicit policy decision in this test.
const EXPECTED_SHARED_FIELD_DIRECTIONS = {
  "src/components/ApiKeysSection.tsx": ["auto"],
  "src/components/AuthenticationStep.tsx": ["ltr", "auto", "ltr", "ltr", "ltr"],
  "src/components/CreateTeamDialog.tsx": ["auto"],
  "src/components/CreateWorkspaceDialog.tsx": ["auto"],
  // Bulk import: words in any script.
  "src/components/DictionaryView.tsx": ["auto"],
  // A word's new spelling, in its detail: a word in any script.
  "src/components/dictionary/DictionaryWordDetail.tsx": ["auto"],
  "src/components/EnterpriseProviderConfig.tsx": ["ltr", "ltr", "ltr", "ltr", "ltr", "ltr"],
  "src/components/ForgotPasswordView.tsx": ["ltr"],
  // Canonical form and spellings are words in any script; the app is an exe name.
  "src/components/GlossaryRuleDialog.tsx": ["auto", "auto", "ltr"],
  // A dictionary word and a test case's checks, from a review: dictated words in any script.
  "src/components/history/HistoryFixes.tsx": ["auto", "auto"],
  // A review's note, then its correction (the wide layout's pane, then the
  // stacked form): dictated words in any script.
  "src/components/history/HistoryReview.tsx": ["auto", "auto", "auto"],
  "src/components/LeaderboardSection.tsx": ["ltr"],
  "src/components/SettingsPage.tsx": ["ltr", "ltr", "ltr", "ltr", "ltr", "ltr"],
  "src/components/SnippetsView.tsx": ["auto", "auto", "auto", "auto"],
  // A typed answer in any script; an API key, always LTR.
  "src/components/dictionary/DictionaryAddField.tsx": ["auto"],
  "src/components/dictionary/DictionaryToolbar.tsx": ["auto"],
  // A word's new spelling: the team-list rows' rename, then Dictionary v2's
  // in-list rename. Words in any script.
  "src/components/dictionary/DictionaryWordList.tsx": ["auto", "auto"],
  "src/components/notes/ActionManagerDialog.tsx": ["auto", "auto", "auto"],
  // A teamspace's description is prose in any script.
  "src/components/notes/CreateSpaceDialog.tsx": ["auto"],
  "src/components/notes/DeleteSpaceDialog.tsx": ["auto"],
  "src/components/notes/FolderNotesPopover.tsx": ["auto"],
  // Names, emails and teams typed in one field: a name may be in any script.
  "src/components/notes/SpacePeopleField.tsx": ["auto"],
  "src/components/notes/UploadAudioView.tsx": ["auto"],
  // The draft of a saved Chat prompt (the built-in one shows as read-only text).
  "src/components/settings/ChatAgentSettings.tsx": ["auto"],
  "src/components/settings/DictationAgentSettings.tsx": ["auto"],
  "src/components/settings/EnterpriseAudioSettings.tsx": ["ltr"],
  "src/components/settings/EnterpriseCheckoutDialog.tsx": ["inherit"],
  // The model picker's filter: model and provider names, typed in any script.
  "src/components/settings/modelPicker/ModelPicker.tsx": ["auto"],
  // A deployment or model name to pick on the custom connection (an id).
  "src/components/settings/modelPicker/ConnectionModelField.tsx": ["ltr"],
  // The custom connection: a replacement key, its name (any script) and its endpoint URL.
  "src/components/settings/CustomConnectionCard.tsx": ["ltr", "auto", "ltr"],
  "src/components/settings/ProfileSection.tsx": ["auto", "ltr", "ltr", "ltr"],
  // Corti's tenant id. The custom endpoint's URL and model id moved to
  // SttCustomEndpointFields, on upstream's ProviderCheckField.
  "src/components/settings/TranscriptionConfigEditor.tsx": ["ltr"],
  // Azure Speech's resource endpoint (a URL).
  "src/components/settings/AiConnectionsPage.tsx": ["ltr"],
  // Teamspace search: names in any script.
  "src/components/settings/TeamSpacesPanel.tsx": ["auto"],
  "src/components/settings/WorkspaceDeveloperTab.tsx": ["auto"],
  "src/components/settings/WorkspaceGeneralSection.tsx": ["auto"],
  // Member search: names in any script.
  "src/components/settings/WorkspaceMembersTab.tsx": ["auto"],
  // A skill's name and the skills search accept text in any script.
  "src/components/skills/CreateSkillScreen.tsx": ["auto"],
  "src/components/skills/SkillSearchInput.tsx": ["auto"],
  "src/components/ui/ApiKeyInput.tsx": ["ltr"],
  "src/components/ui/CustomModelInput.tsx": ["ltr"],
  // A saved prompt's name: prose in any script.
  "src/components/ui/PromptLibraryBar.tsx": ["auto"],
  "src/components/ui/PromptStudio.tsx": ["auto", "auto"],
  // A test case's label and checks are prose in any script; the target app is an exe name,
  // and a style case's bullet and numbered-item counts are numbers.
  "src/components/ui/PromptTestSet.tsx": ["auto", "ltr", "auto", "auto", "ltr"],
  "src/components/ui/ProviderCheckField.tsx": ["ltr"],
  "src/components/ui/SearchableModelList.tsx": ["ltr"],
  // A style's emoji, name and instruction, and the Test input: user text in any script.
  "src/components/ui/StyleStudio.tsx": ["auto", "auto", "auto", "auto"],
};

const EXPECTED_NATIVE_FIELD_DIRECTIONS = {
  "src/components/ApiKeysSection.tsx": ["inherit"],
  "src/components/CommandSearch.tsx": ["auto"],
  // Folder names and search accept user text in any script.
  "src/components/MeetingNotificationFolderPicker.tsx": ["auto", "auto"],
  "src/components/ReferralDashboard.tsx": ["ltr"],
  "src/components/SettingsPage.tsx": ["inherit"],
  // The agent's typed request: prose in any script.
  "src/components/agent/AgentComposer.tsx": ["auto"],
  // An answer card's title and message: prose in any script.
  "src/components/chat/ApprovalCard.tsx": ["auto", "auto"],
  "src/components/chat/ChatInput.tsx": ["auto"],
  // To, Cc, Subject: people's names and prose in any script.
  "src/components/chat/EmailApprovalFields.tsx": ["auto", "auto", "auto"],
  // Title and description, or a comment: prose in any script.
  "src/components/chat/IssueApprovalFields.tsx": ["auto", "auto"],
  // An API key, always LTR; a typed answer in any script.
  "src/components/chat/interactions/ApiKeyCard.tsx": ["ltr"],
  "src/components/chat/interactions/QuestionsCard.tsx": ["auto"],
  // A proposed skill's name and when it's used, and an update's description: prose.
  "src/components/chat/SkillApprovalCard.tsx": ["auto", "auto", "auto", "auto", "auto", "auto"],
  // The Dictionary's word filter (Dictionary v2, the personal list): words in any script.
  "src/components/dictionary/PersonalDictionaryView.tsx": ["auto"],
  // The player's "Back 2 s on resume" checkbox: no text.
  "src/components/history/HistoryAudioPlayer.tsx": ["inherit"],
  // The History search: dictated words in any script.
  "src/components/history/HistoryList.tsx": ["auto"],
  "src/components/notes/ActionManagerDialog.tsx": ["auto", "auto"],
  "src/components/notes/AddNotesToFolderDialog.tsx": ["auto"],
  "src/components/notes/MeetingTranscriptChat.tsx": ["ltr", "auto"],
  "src/components/notes/NoteEditor.tsx": ["auto", "auto"],
  "src/components/notes/NoteEventPicker.tsx": ["auto"],
  "src/components/notes/NoteParticipants.tsx": ["auto"],
  "src/components/notes/NotesOnboarding.tsx": ["auto", "auto", "auto"],
  "src/components/notes/ShareNoteDialog.tsx": ["auto"],
  "src/components/notes/SpaceNameField.tsx": ["auto"],
  // A teamspace's name and description, edited in place in the settings header: prose in any script.
  "src/components/notes/SpaceSettingsDialog.tsx": ["auto", "auto"],
  "src/components/notes/SpacesTree.tsx": ["auto", "auto", "auto", "auto"],
  "src/components/notes/UploadAudioView.tsx": ["ltr", "ltr", "inherit"],
  "src/components/onboarding/DemoStep.tsx": ["auto"],
  "src/components/onboarding/LanguageSelectionStep.tsx": ["auto"],
  "src/components/onboarding/UseCaseStep.tsx": ["auto"],
  // The keys passphrase in Backups: words in any script.
  "src/components/settings/backups/BackupNowSection.tsx": ["auto"],
  // The nightly backup's time, keep counts and size cap: numbers.
  "src/components/settings/backups/NightlyBackupSection.tsx": ["ltr", "ltr", "ltr"],
  "src/components/settings/ProfileSection.tsx": ["inherit"],
  // The custom recording color: a color value, no text.
  "src/components/settings/RecordingIndicatorRows.tsx": ["inherit"],
  // The settings search query: words in any script.
  "src/components/settings/search/SettingsSearchField.tsx": ["auto"],
  "src/components/settings/TeamSettingsDialog.tsx": ["auto"],
  // Email addresses are Latin-script identifiers.
  "src/components/workspace/InvitePeopleView.tsx": ["ltr"],
  // A skill's description is prose; the file pickers are hidden.
  "src/components/skills/CreateSkillScreen.tsx": ["auto", "inherit"],
  "src/components/skills/UploadSkillsScreen.tsx": ["inherit"],
  "src/components/ui/EmojiPicker.tsx": ["auto"],
  "src/components/ui/LanguageSelector.tsx": ["auto"],
  // A skill's instructions: Markdown prose in any script.
  "src/components/ui/LineNumberedTextarea.tsx": ["auto"],
};

test("shared field primitives inherit unless a consumer declares its content direction", async (t) => {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-field-direction-primitives-",
  });
  const { Input } = await vite.ssrLoadModule("/components/ui/input.tsx");
  const { Textarea } = await vite.ssrLoadModule("/components/ui/textarea.tsx");

  const inherited = renderToStaticMarkup(
    React.createElement(Input, { value: "مرحبا OpenWhispr 2.0", readOnly: true })
  );
  assert.doesNotMatch(inherited, /\sdir=/);
  assert.match(inherited, /value="مرحبا OpenWhispr 2.0"/);

  const technicalPassword = renderToStaticMarkup(
    React.createElement(Input, {
      dir: "ltr",
      type: "password",
      value: "سر-sk_ABC/123",
      readOnly: true,
    })
  );
  assert.match(technicalPassword, /\sdir="ltr"/);
  assert.match(technicalPassword, /value="سر-sk_ABC\/123"/);

  const prose = renderToStaticMarkup(
    React.createElement(Textarea, {
      dir: "auto",
      value: "مرحبا OpenWhispr 2.0",
      readOnly: true,
    })
  );
  assert.match(prose, /\sdir="auto"/);
  assert.match(prose, />مرحبا OpenWhispr 2.0<\/textarea>/);

  const { AutoGrowTextarea } = await vite.ssrLoadModule("/components/ui/AutoGrowTextarea.tsx");
  for (const unstyled of [false, true]) {
    const grown = renderToStaticMarkup(
      React.createElement(AutoGrowTextarea, { unstyled, value: "مرحبا", readOnly: true })
    );
    assert.doesNotMatch(grown, /\sdir=/);
    const grownProse = renderToStaticMarkup(
      React.createElement(AutoGrowTextarea, {
        unstyled,
        dir: "auto",
        value: "مرحبا",
        readOnly: true,
      })
    );
    assert.match(grownProse, /\sdir="auto"/);
  }
});

test("every shared Input and Textarea consumer has an explicit reviewed classification", () => {
  const inventory = sharedFieldInventory();
  assert.deepEqual(inventoryByFile(inventory), EXPECTED_SHARED_FIELD_DIRECTIONS);
});

test("native text fields use the same reviewed direction policy", () => {
  const inventory = nativeFieldInventory();
  assert.deepEqual(inventoryByFile(inventory), EXPECTED_NATIVE_FIELD_DIRECTIONS);
});

test("representative prose, identity, secret, and rich-editor surfaces keep their policy", () => {
  assert.match(
    source("src/components/AuthenticationStep.tsx"),
    /<Input\s+dir="ltr"\s+type="password"/
  );
  assert.match(
    source("src/components/ui/ProviderCheckField.tsx"),
    /<Input\s+dir="ltr"\s+\{\.\.\.inputProps\}/
  );
  assert.match(
    source("src/components/dictionary/DictionaryAddField.tsx"),
    /<Input\s+dir="auto"\s+ref=\{inputRef\}/
  );
  assert.match(
    source("src/components/notes/UploadAudioView.tsx"),
    /<input\s+dir="ltr"\s+type="url"/
  );
  assert.match(
    source("src/components/notes/ShareNoteDialog.tsx"),
    /<input\s+dir="auto"[\s\S]*?placeholder=\{t\("noteEditor\.share\.dialog\.searchPlaceholder"\)\}/
  );
  assert.match(
    source("src/components/ui/ApiKeyInput.tsx"),
    /<span\s+dir="ltr"[\s\S]*?\{maskKey\(apiKey\)\}/
  );
  assert.match(
    source("src/components/ui/ApiKeyInput.tsx"),
    /<Input\s+dir="ltr"[\s\S]*?value=\{draft\}/
  );
  assert.match(source("src/components/ui/CopyableCommand.tsx"), /<div\s+dir="ltr"/);
  assert.match(source("src/components/ui/HotkeyInput.tsx"), /<div\s+dir="ltr"/);
  assert.match(
    source("src/components/onboarding/ShortcutSetupStep.tsx"),
    /function HotkeyChord[\s\S]*?<div\s+dir="ltr"/
  );
  assert.match(source("src/components/ErrorBoundary.tsx"), /<pre\s+dir="ltr"/);
  assert.match(
    source("src/components/notes/NoteEditor.tsx"),
    /<div\s+dir="auto"\s+ref=\{titleRef\}/
  );
  assert.match(source("src/components/ui/RichTextEditor.tsx"), /dir: "auto"/);
  assert.match(
    source("src/index.css"),
    /\.rich-text-editor-content \{[\s\S]*?unicode-bidi: plaintext;/
  );
  assert.match(
    source("src/index.css"),
    /\.rich-text-editor-content code,[\s\S]*?direction: ltr;[\s\S]*?unicode-bidi: isolate;/
  );
});
