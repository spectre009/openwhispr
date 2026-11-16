const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { windowsPowerShellEnv } = require("../../src/helpers/windowsPowerShell");

test("drops PSModulePath in any case and keeps everything else", () => {
  const env = {
    Path: "C:\\bin",
    PSModulePath: "a",
    PSMODULEPATH: "b",
    psmodulepath: "c",
    HOME: "h",
  };
  assert.deepEqual(windowsPowerShellEnv({}, env), { Path: "C:\\bin", HOME: "h" });
  assert.equal(env.PSModulePath, "a", "the caller's environment is left alone");
});

test("adds the caller's variables, which win over inherited ones", () => {
  assert.deepEqual(windowsPowerShellEnv({ OW_FILE: "x", HOME: "mine" }, { HOME: "h" }), {
    HOME: "mine",
    OW_FILE: "x",
  });
});

test("reads the current process environment by default", () => {
  const env = windowsPowerShellEnv({ OW_PROBE: "1" });
  assert.equal(env.OW_PROBE, "1");
  assert.ok(Object.keys(env).length > 1);
  assert.equal(
    Object.keys(env).some((key) => key.toLowerCase() === "psmodulepath"),
    false
  );
});

// PowerShell 7's modules first, as a pwsh session passes them on: Get-Acl's
// module then fails to load in Windows PowerShell unless the path is dropped.
const pwshModules = path.join(
  process.env.ProgramFiles || "C:\\Program Files",
  "PowerShell",
  "7",
  "Modules"
);
test(
  "Windows PowerShell loads its own Get-Acl after a PowerShell 7 parent",
  {
    skip:
      process.platform !== "win32"
        ? "Windows PowerShell is Windows only"
        : !fs.existsSync(pwshModules) && "PowerShell 7 isn't installed",
    timeout: 30_000,
  },
  () => {
    const fromPwsh = { ...process.env, PSModulePath: pwshModules };
    const output = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference = 'Stop'; Get-Acl -LiteralPath $env:OW_PROBE | Out-Null; 'ok'",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        env: windowsPowerShellEnv({ OW_PROBE: __filename }, fromPwsh),
      }
    );
    assert.equal(output.trim(), "ok");
  }
);
