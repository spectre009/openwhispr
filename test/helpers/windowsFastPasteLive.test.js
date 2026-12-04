const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

// resources/windows-fast-paste.c on the real Windows clipboard. --no-send keeps the
// keystroke in; test/native/windowsClipboardProbe.c plays the other processes (the
// target reading, a listener slow to let go, another copy). Both are compiled from
// source here (MSVC through vswhere, or cl, gcc or clang on PATH). The user's
// clipboard is saved in memory first and put back afterwards, failures included.
// Opt-in, since it borrows the clipboard for a few seconds:
//   OPENWHISPR_CLIPBOARD_TESTS=1 npm run test:electron -- test/helpers/windowsFastPasteLive.test.js

const live = process.platform === "win32" && process.env.OPENWHISPR_CLIPBOARD_TESTS === "1";
const skip = live ? false : "Windows only, with OPENWHISPR_CLIPBOARD_TESTS=1 (uses the clipboard)";

const ROOT = path.join(__dirname, "..", "..");
const PROBE_EXE = "windowsClipboardProbe.exe";
// Line breaks as given, a supplementary character and a combining modifier: the
// helper's clipboard text must equal what Electron's clipboard.writeText stores,
// measured as UTF-16 with \n kept as \n and one terminator.
const TRANSCRIPT = "OpenWhispr live paste test \u{1F44D}\u{1F3FD}\nsecond line\r\nthird";

function findCompiler() {
  const where = spawnSync("where", ["cl"], { stdio: "ignore", windowsHide: true });
  if (where.status === 0) return { kind: "msvc" };
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe"
  );
  if (fs.existsSync(vswhere)) {
    const install = spawnSync(
      vswhere,
      [
        "-latest",
        "-products",
        "*",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
      ],
      { encoding: "utf8", windowsHide: true }
    ).stdout?.trim();
    const vcvars = install && path.join(install, "VC", "Auxiliary", "Build", "vcvars64.bat");
    if (vcvars && fs.existsSync(vcvars)) return { kind: "msvc", vcvars };
  }
  for (const kind of ["gcc", "clang"]) {
    if (spawnSync(kind, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0) {
      return { kind };
    }
  }
  return null;
}

function compileAll(compiler, directory, targets) {
  if (compiler.kind !== "msvc") {
    for (const { source, output, libs } of targets) {
      const result = spawnSync(
        compiler.kind,
        ["-O2", source, "-o", output, ...libs.map((lib) => `-l${lib}`)],
        { encoding: "utf8", windowsHide: true }
      );
      assert.equal(result.status, 0, result.stderr);
    }
    return;
  }
  const commands = targets.map(
    ({ source, output, libs }) =>
      `cl /nologo /O2 /W4 "${source}" /Fe:"${output}" /Fo:"${output}.obj" ${libs.map((lib) => `${lib}.lib`).join(" ")}`
  );
  if (compiler.vcvars) commands.unshift(`call "${compiler.vcvars}" >nul`);
  const result = spawnSync(
    process.env.ComSpec || "cmd.exe",
    ["/d", "/s", "/c", `"${commands.join(" && ")}"`],
    { cwd: directory, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function lines(output) {
  return output.split(/\r?\n/).filter(Boolean);
}

test(
  "windows-fast-paste owns the transcript on the real clipboard",
  { skip, timeout: 120_000 },
  async (t) => {
    const compiler = findCompiler();
    if (!compiler) {
      t.skip("no C compiler (MSVC, gcc or clang)");
      return;
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-paste-live-"));
    const helper = path.join(directory, "windows-fast-paste.exe");
    const probeExe = path.join(directory, PROBE_EXE);
    const running = new Set();
    let guard = null;
    let saved = false;
    // Stray helpers first, then the user's clipboard back, then the files.
    t.after(async () => {
      const strays = [...running].filter((child) => child !== guard?.child);
      for (const child of strays) child.kill();
      await Promise.all(
        strays.map((child) => new Promise((resolve) => child.on("close", resolve)))
      );
      if (guard) {
        guard.child.stdin.on("error", () => {});
        guard.child.stdin.end("restore\n");
        const { output } = await guard.exited;
        if (saved) {
          assert.match(output, /RESTORED \d+ ok 0/, "the user's clipboard came back byte for byte");
        }
      }
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    compileAll(compiler, directory, [
      {
        source: path.join(ROOT, "resources", "windows-fast-paste.c"),
        output: helper,
        libs: ["user32"],
      },
      {
        source: path.join(ROOT, "test", "native", "windowsClipboardProbe.c"),
        output: probeExe,
        libs: ["user32", "gdi32"],
      },
    ]);

    // `input` goes to stdin, which then closes; `keepStdin` leaves it open.
    const startProcess = (file, args, { input, keepStdin = false } = {}) => {
      const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      running.add(child);
      let output = "";
      const waiters = [];
      child.stdout.on("data", (data) => {
        output += data.toString();
        for (const waiter of waiters) waiter();
      });
      child.stderr.on("data", () => {});
      const exited = new Promise((resolve) => {
        child.on("close", (code) => {
          running.delete(child);
          for (const waiter of waiters) waiter();
          resolve({ code, output });
        });
      });
      // Resolves once `pattern` matches what was printed after `from`; fails if the
      // process exits first.
      const printed = (pattern, from = 0) =>
        new Promise((resolve, reject) => {
          const check = () => {
            if (pattern.test(output.slice(from))) resolve(output.slice(from));
            else if (child.exitCode !== null) reject(new Error(`exited without ${pattern}`));
          };
          waiters.push(check);
          check();
        });
      if (!keepStdin) child.stdin.end(input);
      return { child, printed, exited, output: () => output };
    };

    const startHelper = (budgetMs, session) =>
      startProcess(helper, ["--await-read", String(budgetMs), "--session", session, "--no-send"], {
        input: TRANSCRIPT,
      });

    // Saved in memory before anything touches the clipboard.
    guard = startProcess(probeExe, ["guard"], { keepStdin: true });
    await guard.printed(/SAVED \d+/);
    saved = true;

    // The reader and copier, already running: a read right after PASTE_POSTED comes
    // within milliseconds, ahead of any other app that reads the clipboard on its own.
    const server = startProcess(probeExe, ["serve"], { keepStdin: true });
    await server.printed(/READY/);
    const ask = async (command) => {
      const from = server.output().length;
      server.child.stdin.write(`${command}\n`);
      const reply = lines(await server.printed(/^END -?\d+\r?$/m, from));
      return { status: Number(reply.at(-1).split(" ")[1]), lines: reply.slice(0, -1) };
    };
    const readText = async (command = "read") => {
      const hex = (await ask(command)).lines.find((line) => line.startsWith("TEXT "));
      return hex === undefined ? null : Buffer.from(hex.slice(5), "hex").toString("utf8");
    };

    await t.test("advertises the protocol", () => {
      const capabilities = spawnSync(helper, ["--capabilities"], { encoding: "utf8" }).stdout;
      assert.match(capabilities, /\bclipboard-wait-v1\b/);
      assert.match(capabilities, /\bawait-read-v1\b/);
    });

    await t.test("the first reader gets Electron's exact text and is named", async () => {
      const paste = startHelper(3000, "live-read");
      await paste.printed(/^PASTE_POSTED /m);

      // Formats and markers, without asking for the text. Names may hold spaces; the
      // data's hex follows the name.
      const formats = (await ask("inspect")).lines;
      const named = (name) => {
        const line = formats.find((entry) =>
          entry.replace(/^FORMAT \d+ /, "").startsWith(`${name} `)
        );
        return line?.slice(line.indexOf(name) + name.length).trim();
      };
      assert.ok(
        formats.some((line) => line.startsWith("FORMAT 13 ")),
        "CF_UNICODETEXT"
      );
      assert.equal(named("CanIncludeInClipboardHistory"), "00000000");
      assert.equal(named("CanUploadToCloudClipboard"), "00000000");
      assert.ok(named("ExcludeClipboardContentFromMonitorProcessing") !== undefined);
      assert.ok(named("Clipboard Viewer Ignore") !== undefined);
      assert.equal(named("OpenWhispr Paste Session"), Buffer.from("live-read").toString("hex"));

      const dump = (await ask("dump")).lines;
      assert.ok(
        dump.includes(`HEX ${Buffer.from(`${TRANSCRIPT}\0`, "utf16le").toString("hex")}`),
        "UTF-16 with \\n kept and one terminator, as Electron writes it"
      );

      const { code, output } = await paste.exited;
      assert.equal(code, 0);
      const report = lines(output);
      assert.deepEqual(
        report.map((line) => line.split(" ")[0]),
        [
          "CLIPBOARD_MARKERS",
          "FOCUS",
          "CLIPBOARD_WAIT",
          "PASTE_INJECTING",
          "PASTE_POSTED",
          "PASTE_READER",
          "PASTE_READ",
          "PASTE_OK",
        ]
      );
      assert.equal(report[0], "CLIPBOARD_MARKERS 1");
      assert.match(report[5], /^PASTE_READER pid=\d+ session=\d+ parent=\d+/);
      assert.match(report[6], new RegExp(`^PASTE_READ \\d+ reader=${PROBE_EXE} is=self holders=`));
      assert.equal(await readText(), TRANSCRIPT, "the text outlives the helper");
    });

    // A copy of the probe named like a VM client stands in for one; --no-send keeps the
    // keystroke in and --restore-window names it as the paste's target.
    await t.test(
      "a paste for a remote-desktop or VM client goes on without the markers",
      async () => {
        const client = path.join(directory, "parsecd.exe");
        fs.copyFileSync(probeExe, client);
        const window = startProcess(client, ["window"], { keepStdin: true });
        const hwnd = /^WINDOW (\S+)/m.exec(await window.printed(/^WINDOW \S+/m))[1];
        const paste = startProcess(
          helper,
          [
            "--await-read",
            "300",
            "--session",
            "live-remote",
            "--no-send",
            "--restore-window",
            hwnd,
          ],
          { input: TRANSCRIPT }
        );
        await paste.printed(/^PASTE_POSTED /m);

        const inspected = (await ask("inspect")).lines;
        const formats = inspected.map((line) => line.replace(/^FORMAT \d+ /, ""));
        for (const marker of [
          "ExcludeClipboardContentFromMonitorProcessing",
          "CanIncludeInClipboardHistory",
          "CanUploadToCloudClipboard",
          "Clipboard Viewer Ignore",
        ]) {
          assert.ok(!formats.some((format) => format.startsWith(`${marker} `)), marker);
        }
        assert.ok(
          formats.includes(`OpenWhispr Paste Session ${Buffer.from("live-remote").toString("hex")}`)
        );
        assert.ok(inspected.includes("FORMAT 13 -"), "CF_UNICODETEXT");

        const { code, output } = await paste.exited;
        window.child.stdin.end();
        assert.equal(code, 0);
        assert.match(output, /^CLIPBOARD_MARKERS 0$/m);
        // Without the markers, clipboard history may be the first reader.
        t.diagnostic(
          `remote verdict: ${/^PASTE_(?:READ|NOT_READ|REPLACED).*$/m.exec(output)?.[0]}`
        );
        assert.equal(await readText(), TRANSCRIPT);
      }
    );

    await t.test("a reader without a window reads as unknown", async () => {
      const paste = startHelper(3000, "live-null");
      await paste.printed(/^PASTE_POSTED /m);
      assert.equal(await readText("read-null"), TRANSCRIPT);
      const { output } = await paste.exited;
      const read = /^PASTE_READ \d+ reader=(\S+) is=(\w+) holders=/m.exec(output);
      assert.ok(read, output);
      if (read[1] === "?") {
        assert.equal(read[2], "unknown");
      } else {
        // Windows clipboard services can materialize a promise before the
        // windowless probe. The probe still gets the exact text, but the
        // helper can only identify the service's earlier first read.
        assert.equal(read[2], "other");
        t.diagnostic(`another clipboard reader preempted the windowless probe: ${read[1]}`);
      }
    });

    await t.test("a listener holding the clipboard delays the paste and is named", async () => {
      const holder = startProcess(probeExe, ["hold", "200"]);
      await holder.printed(/READY/);
      const paste = startHelper(300, "live-hold");
      const [{ output }] = await Promise.all([paste.exited, holder.exited]);
      const wait = /^CLIPBOARD_WAIT (\d+) busy=0 holders=(.*)$/m.exec(output);
      assert.ok(wait, output);
      assert.ok(Number(wait[1]) >= 100, `waited ${wait[1]} ms`);
      assert.ok(wait[2].trim().split(",").includes(PROBE_EXE), wait[2]);
      // Nothing read it within the budget: rendered and left on the clipboard.
      assert.match(output, /^PASTE_NOT_READ holders=/m);
      assert.equal(await readText(), TRANSCRIPT);
    });

    await t.test("a plain paste waits for a free clipboard too", async () => {
      const holder = startProcess(probeExe, ["hold", "300"]);
      await holder.printed(/READY/);
      assert.equal((await ask("copy plain paste")).status, 0);
      const paste = startProcess(helper, ["--no-send"]);
      const [{ code, output }] = await Promise.all([paste.exited, holder.exited]);
      assert.equal(code, 0);
      assert.deepEqual(
        lines(output).map((line) => line.split(" ")[0]),
        ["FOCUS", "CLIPBOARD_WAIT", "PASTE_INJECTING", "PASTE_OK"]
      );
      assert.ok(/^CLIPBOARD_WAIT \d+ busy=0 holders=(.*)$/m.exec(output)[1].includes(PROBE_EXE));
    });

    await t.test("another copy before the read is reported as replaced", async () => {
      const paste = startHelper(3000, "live-replaced");
      await paste.printed(/^PASTE_POSTED /m);
      assert.equal((await ask("copy copied meanwhile")).status, 0);
      const { output } = await paste.exited;
      assert.match(output, /^PASTE_REPLACED holders=/m);
      assert.equal(await readText(), "copied meanwhile");
    });

    await t.test("nothing read in the budget leaves the transcript readable", async () => {
      const paste = startHelper(300, "live-unread");
      const { code, output } = await paste.exited;
      assert.equal(code, 0);
      assert.match(output, /^PASTE_NOT_READ holders=/m);
      assert.equal(await readText(), TRANSCRIPT);
    });
  }
);

// Runs everywhere: the clients whose pastes the helper leaves unmarked, so their
// clipboard redirection still forwards the transcript (compared case-insensitively).
test("the helper leaves the markers off for remote-desktop and VM clients", () => {
  const source = fs.readFileSync(path.join(ROOT, "resources", "windows-fast-paste.c"), "utf8");
  const table = /REMOTE_CLIENT_EXES\[\] = \{([^}]*)\}/.exec(source)[1];
  const names = [...table.matchAll(/"([^"]+)"/g)].map((match) => match[1].toLowerCase()).sort();
  assert.deepEqual(names, [
    "cdviewer.exe",
    "msrdc.exe",
    "msrdcw.exe",
    "mstsc.exe",
    "parsecd.exe",
    "rdcman.exe",
    "virtualboxvm.exe",
    "vmconnect.exe",
    "vmplayer.exe",
    "vmware-view.exe",
    "vmware.exe",
    "wfica32.exe",
    "windows365.exe",
  ]);
  assert.match(
    source,
    /_stricmp\(exeName, REMOTE_CLIENT_EXES\[i\]\)/,
    "compared case-insensitively"
  );
});

test("only the verified Remote Desktop reader is classified as clipboard transport", () => {
  const source = fs.readFileSync(path.join(ROOT, "resources", "windows-fast-paste.c"), "utf8");
  assert.match(source, /IsClipboardTransportExe/);
  assert.match(source, /_stricmp\(exeName, "msrdc\.exe"\) == 0/);
  assert.match(source, /if \(IsClipboardTransportExe\(readerExe\)\) return "transport"/);
});

test("the legacy Windows console keeps terminal detection but pastes with Ctrl+V", () => {
  const source = fs.readFileSync(path.join(ROOT, "resources", "windows-fast-paste.c"), "utf8");
  assert.match(source, /"ConsoleWindowClass"/, "the legacy console remains a terminal");
  assert.match(
    source,
    /UsesTerminalPasteShortcut[\s\S]*isTerminal && _stricmp\(className, "ConsoleWindowClass"\) != 0/
  );
  assert.match(
    source,
    /useTerminalPasteShortcut = UsesTerminalPasteShortcut\(isTerminal, className\)/
  );
  assert.match(
    source,
    /else if \(useTerminalPasteShortcut\)\s+\{\s+result = SendPasteTerminal\(\);/
  );
  assert.match(source, /else \{\s+result = SendPasteNormal\(\);/);
  assert.match(source, /useTerminalPasteShortcut \? "ctrl\+shift\+v" : "ctrl\+v"/);
  assert.doesNotMatch(source, /\bisTerminal \? "ctrl\+shift\+v"/);
  assert.match(source, /PASTE_POSTED %s %s\\n", className, keys/);
  assert.match(source, /PASTE_OK %s %s\\n", className, keys/);
  assert.match(
    source,
    /copyMode \? \(isTerminal \? "ctrl\+shift\+c" : "ctrl\+c"\)/,
    "copy behavior is unchanged"
  );
  assert.match(
    source,
    /if \(!isTerminal && gotExeName\)\s+\{\s+isTerminal = IsTerminalExe\(exeName\);/,
    "executable-based terminal detection still feeds the same paste predicate"
  );
});

test("the helper logs numeric reader and target process identities before the verdict", () => {
  const source = fs.readFileSync(path.join(ROOT, "resources", "windows-fast-paste.c"), "utf8");
  assert.match(source, /SessionOf\(DWORD pid\)/);
  assert.match(source, /PASTE_READER pid=%lu session=%lu parent=%lu parentSession=%lu/);
  assert.match(source, /targetPid=%lu targetSession=%lu targetParent=%lu targetParentSession=%lu/);
  assert.match(source, /SessionOf\(g_owner\.readerPid\)/);
});
