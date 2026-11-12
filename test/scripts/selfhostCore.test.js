const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../../scripts/selfhost/core.js");

const dataOf = (overrides = {}) => {
  const data = {};
  for (const p of core.DATA_PATHS) data[p] = `hash-of-${p}`;
  return { ...data, ...overrides };
};

test("release ids sort chronologically and carry the short sha", () => {
  const id = core.releaseId(new Date(2026, 9, 11, 9, 5, 7), "0123456789abcdef");
  assert.equal(id, "20261011-090507-01234567");
  const later = core.releaseId(new Date(2026, 9, 11, 10, 0, 0), "ffffffff00000000");
  assert.deepEqual([later, id].sort(), [id, later]);
});

test("retention keeps the newest entries and never prunes a pinned one", () => {
  const ids = ["20261001-a", "20261002-b", "20261003-c", "20261004-d", "20261005-e"];
  assert.deepEqual(core.selectPrunable(ids, { keep: 3 }), ["20261001-a", "20261002-b"]);
  assert.deepEqual(core.selectPrunable(ids, { keep: 3, pinned: ["20261001-a"] }), ["20261002-b"]);
  assert.deepEqual(core.selectPrunable(ids, { keep: 10 }), []);
});

test("the Run entry starts the installed exe hidden, like the official app", () => {
  assert.equal(
    core.runEntryValue("C:\\Apps\\OpenWhispr.exe"),
    '"C:\\Apps\\OpenWhispr.exe" --hidden'
  );
});

test("StartupApproved marks a disabled startup app with an odd first byte", () => {
  assert.equal(core.isStartupApprovedDisabled("030000000000000000000000"), true);
  assert.equal(core.isStartupApprovedDisabled("020000000000000000000000"), false);
  assert.equal(core.isStartupApprovedDisabled("060000000000000000000000"), false);
  assert.equal(core.isStartupApprovedDisabled(null), false);
});

test("the renderer build is settled only once the latest build in the newest session finished", () => {
  assert.equal(core.rendererBuildSettled(""), false);
  assert.equal(core.rendererBuildSettled("===== t1 start\nbuild started\n"), false);
  assert.equal(core.rendererBuildSettled("===== t1 start\nbuild started\nbuilt in 2s\n"), true);
  assert.equal(
    core.rendererBuildSettled("===== t1 start\nbuild started\nbuilt in 2s\nbuild started\n"),
    false,
    "a rebuild in progress is not settled"
  );
  assert.equal(
    core.rendererBuildSettled("===== t1 start\nbuild started\nbuilt in 2s\n===== t2 start\n"),
    false,
    "a new watcher session has not built yet"
  );
});

test("a Dev whose window failed to load is detected from its log", () => {
  assert.equal(
    core.devStartFailed("Failed to start app: Error: ERR_FILE_NOT_FOUND (-6) loading 'file:///x'"),
    true
  );
  assert.equal(core.devStartFailed("[INFO][cli-bridge] CLI bridge started"), false);
  assert.equal(core.devStartFailed(""), false);
});

test("the helper fingerprint follows build inputs and ignores everything else", () => {
  const tree = (overrides = {}) =>
    [
      ["100644 blob aaa", "scripts/build-windows-key-listener.js"],
      ["100644 blob bbb", "scripts/download-qdrant.js"],
      ["100644 blob ccc", "scripts/lib/download-utils.js"],
      ["100644 blob ddd", "resources/windows-key-listener.c"],
      ["100644 blob eee", "package.json"],
      ["100644 blob fff", "src/App.jsx"],
      ["100644 blob ggg", "scripts/selfhost/core.js"],
    ]
      .map(([meta, p]) => `${overrides[p] || meta}\t${p}`)
      .join("\n");

  const base = core.helperFingerprint(tree());
  assert.equal(core.helperFingerprint(tree({ "src/App.jsx": "100644 blob 999" })), base);
  assert.equal(
    core.helperFingerprint(tree({ "scripts/selfhost/core.js": "100644 blob 999" })),
    base
  );
  for (const p of [
    "scripts/build-windows-key-listener.js",
    "scripts/download-qdrant.js",
    "scripts/lib/download-utils.js",
    "resources/windows-key-listener.c",
    "package.json",
  ]) {
    assert.notEqual(core.helperFingerprint(tree({ [p]: "100644 blob 999" })), base, p);
  }
});

test("a compile-first helper that was downloaded instead is reported", () => {
  const log = [
    "[windows-key-listener] Successfully built with MSVC",
    "[windows-text-monitor] Successfully downloaded prebuilt binary",
    "[windows-process-stats] Successfully built with MSVC",
    "[windows-mic-listener] Successfully built with MSVC",
    "[windows-system-audio-helper] Successfully built with MSVC",
    "[windows-fast-paste] Successfully built with MSVC",
  ].join("\n");
  assert.deepEqual(core.helpersNotCompiled(log), ["windows-text-monitor"]);
  assert.deepEqual(
    core.helpersNotCompiled(
      [
        "[windows-key-listener] Successfully built with MSVC",
        "[windows-text-monitor] Successfully built with MSVC",
        "[windows-process-stats] Successfully built with MinGW-w64",
        "[windows-mic-listener] Successfully built with MSVC",
        "[windows-system-audio-helper] Successfully built with Clang",
        "[windows-fast-paste] Successfully built with MSVC",
      ].join("\n")
    ),
    []
  );
});

test("the process stats helper must compile too: it has no prebuilt download", () => {
  assert.ok(core.COMPILED_HELPERS.includes("windows-process-stats"));
  assert.ok(
    core
      .helpersNotCompiled(
        "[windows-key-listener] Successfully built with MSVC\n[windows-text-monitor] Successfully built with MSVC"
      )
      .includes("windows-process-stats")
  );
});

// Each one calls FreeConsole() when piped, so a downloaded upstream binary
// would bring its console host back.
test("the mic listener, system audio helper and fast paste compile from source too", () => {
  for (const name of [
    "windows-mic-listener",
    "windows-system-audio-helper",
    "windows-fast-paste",
  ]) {
    assert.ok(core.COMPILED_HELPERS.includes(name), name);
    assert.ok(
      !core.DOWNLOAD_FIRST_HELPER_SOURCES.includes(`resources/${name}.c`),
      `${name} is no longer download-first`
    );
  }
  assert.deepEqual(
    core.helpersNotCompiled(
      [
        "[windows-key-listener] Successfully built with MSVC",
        "[windows-text-monitor] Successfully built with MSVC",
        "[windows-process-stats] Successfully built with MSVC",
        "[windows-mic-listener] Successfully downloaded prebuilt binary",
        "[windows-system-audio-helper] Successfully downloaded prebuilt binary",
        "[windows-fast-paste] Successfully downloaded prebuilt binary",
      ].join("\n")
    ),
    ["windows-mic-listener", "windows-system-audio-helper", "windows-fast-paste"]
  );
});

test("data hashes cover every data path and treat a missing file as null", () => {
  const hashes = core.dataHashes((p) => (p.endsWith("noteUndo.js") ? null : `content ${p}`));
  assert.deepEqual(Object.keys(hashes), core.DATA_PATHS);
  assert.equal(hashes["src/helpers/noteUndo.js"], null);
  assert.equal(hashes["src/helpers/database.js"], core.sha256("content src/helpers/database.js"));
});

test("writers are recorded once per sha, dirtiness and data code", () => {
  const writer = { sha: "a".repeat(40), dirty: false, data: dataOf() };
  let writers = core.addWriter([], writer);
  writers = core.addWriter(writers, writer);
  assert.equal(writers.length, 1);
  writers = core.addWriter(writers, {
    ...writer,
    dirty: true,
    data: dataOf({ "src/helpers/database.js": "x" }),
  });
  assert.equal(writers.length, 2);
});

test("data guard: same data code or a committed ancestor writer is allowed", () => {
  const target = { sha: "t", data: dataOf({ "src/helpers/database.js": "new" }) };
  const sameCode = {
    sha: "other-branch",
    dirty: false,
    data: dataOf({ "src/helpers/database.js": "new" }),
  };
  const ancestor = { sha: "old", dirty: false, data: dataOf() };
  const decision = core.guardDecision({
    writers: [sameCode, ancestor],
    target,
    isAncestor: (writerSha) => writerSha === "old",
  });
  assert.deepEqual(decision, { allowed: true, blockers: [] });
});

test("data guard: going back to older data code is refused, naming the changed files", () => {
  const newer = { sha: "new", dirty: false, data: dataOf({ "src/helpers/database.js": "v2" }) };
  const target = { sha: "old", data: dataOf() };
  const decision = core.guardDecision({ writers: [newer], target, isAncestor: () => false });
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockers[0].paths, ["src/helpers/database.js"]);
  assert.match(
    core.renderGuardRefusal({ targetLabel: "old", blockers: decision.blockers }),
    /--accept-data-risk/
  );
});

test("data guard: an uncommitted Dev change to data code refuses even for a descendant", () => {
  const dirtyDev = {
    sha: "base",
    dirty: true,
    data: dataOf({ "src/stores/settingsStore.ts": "wip" }),
  };
  const target = { sha: "child", data: dataOf({ "src/stores/settingsStore.ts": "committed" }) };
  const decision = core.guardDecision({ writers: [dirtyDev], target, isAncestor: () => true });
  assert.equal(decision.allowed, false);
});

test("data guard: an uncommitted Dev change later committed counts as that commit", () => {
  // Dev ran feature work uncommitted on "base"; it was committed as "feature",
  // and "next" changed the same file again on top of it.
  const dirtyDev = {
    sha: "base",
    dirty: true,
    data: dataOf({ "src/stores/settingsStore.ts": "feature" }),
  };
  const target = { sha: "next", data: dataOf({ "src/stores/settingsStore.ts": "next" }) };
  const candidates = [
    { sha: "next", data: target.data },
    { sha: "feature", data: dataOf({ "src/stores/settingsStore.ts": "feature" }) },
  ];
  const seen = [];
  const decision = core.guardDecision({
    writers: [dirtyDev],
    target,
    isAncestor: () => true,
    committedCandidates: (writer, forTarget) => {
      seen.push([writer.sha, forTarget.sha]);
      return candidates;
    },
  });
  assert.deepEqual(decision, { allowed: true, blockers: [] });
  assert.deepEqual(seen, [["base", "next"]]);
  assert.equal(core.committedAs(dirtyDev, candidates), "feature");
});

test("data guard: an uncommitted change that no commit carries still refuses", () => {
  const dirtyDev = {
    sha: "base",
    dirty: true,
    data: dataOf({
      "src/stores/settingsStore.ts": "feature",
      "src/helpers/database.js": "experiment",
    }),
  };
  const target = { sha: "next", data: dataOf({ "src/stores/settingsStore.ts": "next" }) };
  // Same settings code as a commit, but its database.js experiment was never committed.
  const candidates = [
    { sha: "feature", data: dataOf({ "src/stores/settingsStore.ts": "feature" }) },
  ];
  const decision = core.guardDecision({
    writers: [dirtyDev],
    target,
    isAncestor: () => true,
    committedCandidates: () => candidates,
  });
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockers[0].paths.sort(), [
    "src/helpers/database.js",
    "src/stores/settingsStore.ts",
  ]);
  assert.equal(core.committedAs(dirtyDev, candidates), null);
  assert.equal(core.committedAs(dirtyDev, []), null);
});

test("data guard: one uncommitted writer matching a commit does not excuse another", () => {
  const committedLater = {
    sha: "base",
    dirty: true,
    data: dataOf({ "src/stores/settingsStore.ts": "feature" }),
  };
  const abandoned = {
    sha: "base",
    dirty: true,
    data: dataOf({ "src/helpers/database.js": "experiment" }),
  };
  const target = { sha: "next", data: dataOf({ "src/stores/settingsStore.ts": "feature" }) };
  const candidates = [
    { sha: "feature", data: dataOf({ "src/stores/settingsStore.ts": "feature" }) },
  ];
  const decision = core.guardDecision({
    writers: [committedLater, abandoned],
    target,
    isAncestor: () => true,
    committedCandidates: () => candidates,
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.blockers.length, 1);
  assert.equal(decision.blockers[0].writer, abandoned);
});

test("data guard: candidates are read lazily and the search stops at the first match", () => {
  const dirtyDev = {
    sha: "base",
    dirty: true,
    data: dataOf({ "src/stores/settingsStore.ts": "feature" }),
  };
  const read = [];
  function* candidates() {
    for (const [sha, value] of [
      ["next", "next"],
      ["feature", "feature"],
      ["older", "older"],
    ]) {
      read.push(sha);
      yield { sha, data: dataOf({ "src/stores/settingsStore.ts": value }) };
    }
  }
  assert.equal(core.committedAs(dirtyDev, candidates()), "feature");
  assert.deepEqual(read, ["next", "feature"]);
});

test("data guard: committed writers never consult the candidates", () => {
  const diverged = { sha: "other", dirty: false, data: dataOf({ "src/helpers/database.js": "x" }) };
  const target = { sha: "t", data: dataOf() };
  const decision = core.guardDecision({
    writers: [diverged],
    target,
    isAncestor: () => false,
    committedCandidates: () => {
      throw new Error("consulted for a committed writer");
    },
  });
  assert.equal(decision.allowed, false);
});

test("data guard: Dev that only touched renderer code never blocks going back to Stable", () => {
  const dev = { sha: "feature", dirty: true, data: dataOf() };
  const stable = { sha: "main", data: dataOf() };
  assert.equal(
    core.guardDecision({ writers: [dev], target: stable, isAncestor: () => false }).allowed,
    true
  );
});

test("rollback steps name the release, installer and snapshots", () => {
  const text = core.renderRollbackSteps({
    release: { id: "r1", sha: "abcdef0123", subject: "fix", installer: "C:\\r1\\setup.exe" },
    snapshots: [
      { id: "s1", pinned: true, writers: [{ sha: "1c123e87aa", label: "official 1.10.2" }] },
    ],
    paths: { dataDir: "D", backupsDir: "B", qdrantDir: "Q" },
  });
  assert.match(text, /r1 \(abcdef01 fix\)/);
  assert.match(text, /"C:\\r1\\setup\.exe" \/S \/currentuser/);
  assert.match(text, /s1 \[pinned\]: writers 1c123e87 \(official 1\.10\.2\)/);
  assert.match(core.renderRollbackSteps({ release: null }), /No earlier/);
});

test("arguments: command, flags in camelCase, --cdp port, positionals", () => {
  assert.deepEqual(core.parseArgs(["ship", "main~1", "--accept-data-risk", "--test"]), {
    command: "ship",
    options: { positional: ["main~1"], acceptDataRisk: true, test: true },
  });
  assert.deepEqual(core.parseArgs(["dev", "--cdp", "9333"]), {
    command: "dev",
    options: { positional: [], cdpPort: 9333 },
  });
  assert.equal(core.parseArgs([]).command, "status");
});

// ship's check of the installed build-info.json (scripts/afterPack.js stamps it)
const SHIPPED = "a".repeat(40);
const stamp = (overrides = {}) => ({
  builtAt: "2026-10-25T07:45:12.345Z",
  commit: SHIPPED,
  dirty: false,
  source: "selfhost",
  version: "1.10.3",
  ...overrides,
});
const NO_LOG = { exists: false, showsSha: false };

test("ship check: the installed build-info.json is this ship's, so the commit is confirmed", () => {
  const result = core.shippedCommitCheck({
    sha: SHIPPED,
    installed: stamp(),
    built: stamp(),
    log: NO_LOG,
  });
  assert.deepEqual(result, { problems: [], notes: [], confirmed: true });
});

test("ship check: an installed build-info.json naming another commit fails", () => {
  const other = "b".repeat(40);
  const result = core.shippedCommitCheck({
    sha: SHIPPED,
    installed: stamp({ commit: other }),
    built: stamp(),
    log: { exists: true, showsSha: false },
  });
  assert.equal(result.confirmed, false);
  assert.match(result.problems[0], new RegExp(`names commit ${other}, expected ${SHIPPED}`));
  assert.match(result.problems[1], /System Info line does not show the shipped commit/);
});

test("ship check: an unreadable installed build-info.json reads as an unknown commit", () => {
  const unknown = { builtAt: null, commit: null, dirty: null, source: null, version: null };
  const result = core.shippedCommitCheck({
    sha: SHIPPED,
    installed: unknown,
    built: stamp(),
    log: NO_LOG,
  });
  assert.match(result.problems[0], /names commit unknown/);
});

test("ship check: the same commit from another packaging (older build time) fails", () => {
  const result = core.shippedCommitCheck({
    sha: SHIPPED,
    installed: stamp({ builtAt: "2026-10-24T01:00:00.000Z" }),
    built: stamp(),
    log: NO_LOG,
  });
  assert.equal(result.confirmed, false);
  assert.match(result.problems[0], /built at 2026-10-24T01:00:00\.000Z, not by this ship/);
});

test("ship check: this ship's package had build-info.json but the install has none", () => {
  const result = core.shippedCommitCheck({
    sha: SHIPPED,
    installed: null,
    built: stamp(),
    log: { exists: true, showsSha: true },
  });
  assert.equal(result.confirmed, false);
  assert.match(result.problems[0], /no build-info\.json, though this ship's package has one/);
});

test("ship check: a commit from before the stamp is checked by the log, as before", () => {
  const before = { sha: SHIPPED, installed: null, built: null };
  const shown = core.shippedCommitCheck({ ...before, log: { exists: true, showsSha: true } });
  assert.deepEqual(shown.problems, []);
  assert.match(shown.notes[0], /predates build-info\.json/);

  const notShown = core.shippedCommitCheck({ ...before, log: { exists: true, showsSha: false } });
  assert.deepEqual(notShown.problems, [
    "the new log's System Info line does not show the shipped commit",
  ]);

  const noLog = core.shippedCommitCheck({ ...before, log: NO_LOG });
  assert.deepEqual(noLog.problems, []);
  assert.match(noLog.notes[1], /no new log file/);
});

test("ship check: with the commit confirmed, a log without System Info is only a note", () => {
  // Problems-only logging writes a log file without the info-level System Info line
  const result = core.shippedCommitCheck({
    sha: SHIPPED,
    installed: stamp(),
    built: stamp(),
    log: { exists: true, showsSha: false },
  });
  assert.deepEqual(result.problems, []);
  assert.equal(result.confirmed, true);
  assert.match(result.notes[0], /does not show the shipped commit \(build-info\.json does\)/);
});

test("ship --e2e runs only a commit that carries the harness", () => {
  assert.deepEqual(core.e2eShipStep({ requested: false, harnessInCommit: false }), {
    run: false,
    error: null,
  });
  assert.deepEqual(core.e2eShipStep({ requested: true, harnessInCommit: true }), {
    run: true,
    error: null,
  });
  const older = core.e2eShipStep({ requested: true, harnessInCommit: false });
  assert.equal(older.run, false);
  assert.match(older.error, /no e2e harness \(scripts\/e2e\/run\.js\); ship it without --e2e/);
  assert.equal(core.E2E_HARNESS, "scripts/e2e/run.js");
  assert.deepEqual(core.parseArgs(["ship", "--e2e"]), {
    command: "ship",
    options: { positional: [], e2e: true },
  });
});

test("ship --e2e installs only when every route passed", () => {
  assert.equal(core.e2eShipOutcome(0).install, true);
  for (const [code, pattern] of [
    [1, /a route failed or a safety check changed/],
    [2, /could not set up/],
    [3, /ended abnormally \(3\)/],
    [null, /ended abnormally \(null\)/],
  ]) {
    const outcome = core.e2eShipOutcome(code);
    assert.equal(outcome.install, false, `exit ${code} must not install`);
    assert.match(outcome.message, pattern);
  }
});

test("the e2e harness's processes are none of Dev's, and only vite build --watch is the watcher", () => {
  const repo = "C:\\Git\\openwhispr";
  const installDir = "C:\\Users\\me\\AppData\\Local\\Programs\\OpenWhispr";
  const node = "C:\\nvm\\v24\\node.exe";
  const electron = `${repo}\\node_modules\\electron\\dist\\electron.exe`;
  const helper = `${repo}\\resources\\bin\\windows-key-listener.exe`;
  const row = (ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine) => ({
    ProcessId,
    ParentProcessId,
    Name,
    ExecutablePath,
    CommandLine,
  });
  const processes = [
    row(
      10,
      1,
      "OpenWhispr.exe",
      `${installDir}\\OpenWhispr.exe`,
      `"${installDir}\\OpenWhispr.exe"`
    ),
    // Dev, started by selfhost dev.
    row(
      20,
      1,
      "node.exe",
      node,
      `"${node}" ${repo}\\node_modules\\vite\\bin\\vite.js build --watch`
    ),
    row(21, 1, "node.exe", node, `"${node}" ${repo}\\scripts\\run-electron.js`),
    row(22, 21, "electron.exe", electron, `"${electron}" .`),
    row(23, 22, "electron.exe", electron, `"${electron}" --type=renderer`),
    row(24, 22, "windows-key-listener.exe", helper, `"${helper}" F8`),
    // The harness: its root carries no repo path, its Vite is a dev server.
    row(30, 2, "node.exe", node, `"${node}" scripts/e2e/run.js --routes azure-copilot`),
    row(31, 30, "node.exe", node, `"${node}" ${repo}\\node_modules\\vite\\bin\\vite.js`),
    row(32, 30, "node.exe", node, `"${node}" ${repo}\\scripts\\run-electron.js --dev`),
    row(33, 32, "electron.exe", electron, `"${electron}" . --dev`),
    row(34, 33, "electron.exe", electron, `"${electron}" --type=gpu-process`),
    row(35, 33, "windows-key-listener.exe", helper, `"${helper}" F23`),
    // A harness Electron whose run crashed: its parent is gone, so it's Dev's to clean up.
    row(40, 999, "electron.exe", electron, `"${electron}" . --dev`),
  ];
  const ids = (list) => list.map((p) => p.ProcessId).sort((a, b) => a - b);
  const c = core.classifyProcesses(processes, { repo, installDir });
  assert.deepEqual(ids(c.stableMains), [10]);
  assert.deepEqual(ids(c.watchers), [20]);
  assert.deepEqual(ids(c.launchers), [21]);
  assert.deepEqual(ids(c.devElectron), [22, 23, 40]);
  assert.deepEqual(ids(c.devMains), [22, 40]);
  assert.deepEqual(ids(c.devHelpers), [24]);
  assert.deepEqual(ids(c.harness), [30, 31, 32, 33, 34, 35]);
  // A Vite dev server someone started by hand is no renderer watcher either.
  const manual = [
    row(50, 1, "node.exe", node, `"${node}" ${repo}\\node_modules\\vite\\bin\\vite.js`),
  ];
  assert.deepEqual(core.classifyProcesses(manual, { repo, installDir }).watchers, []);
});
