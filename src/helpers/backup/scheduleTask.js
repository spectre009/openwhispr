// The nightly backup's Windows task, through PowerShell's ScheduledTasks cmdlets (Node can't
// reach Task Scheduler): read it, register a definition, remove it, start it. Shared by the app
// (Settings › Backups) and `openwhispr-data schedule`. Scripts go as -EncodedCommand and every
// value is quoted or base64-encoded, so nothing in a path or the XML can break out of them.

const { execFile } = require("child_process");
const { windowsPowerShellEnv } = require("../windowsPowerShell");
const { TASK_PATH } = require("./schedule");

const TIMEOUT_MS = 60_000;

/** A PowerShell single-quoted string (typographic single quotes are quote marks too). */
const q = (s) => `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");
const fromB64 = (s) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${q(b64(s))}))`;

/** Runs a script in Windows PowerShell; resolves { status, stdout, stderr } (status null: timed out). */
function runPowerShell(script, { timeoutMs = TIMEOUT_MS } = {}) {
  const prelude = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n";
  const encoded = Buffer.from(prelude + script, "utf16le").toString("base64");
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        env: windowsPowerShellEnv(),
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const timedOut = error?.killed || error?.signal === "SIGTERM";
        resolve({
          status: timedOut ? null : error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      }
    );
  });
}

class TaskError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function createScheduleTask({ name, run = runPowerShell }) {
  const head = ["$ErrorActionPreference = 'Stop'", `$tp = ${q(TASK_PATH)}; $tn = ${q(name)}`];

  async function runJson(lines, what) {
    const r = await run([...head, ...lines].join("\n"));
    if (r.status === null)
      throw new TaskError(`${what}: Task Scheduler didn't answer in time`, "TASK_TIMEOUT");
    const last = r.stdout.trim().split(/\r?\n/).pop() ?? "";
    if (r.status !== 0) {
      const detail = (r.stderr.trim() || last).split(/\r?\n/)[0];
      throw new TaskError(`${what}: ${detail}`, "TASK_FAILED");
    }
    try {
      return JSON.parse(last);
    } catch {
      throw new TaskError(`${what}: unexpected answer from PowerShell`, "TASK_FAILED");
    }
  }

  const iso =
    "$fmt = { param($d) if ($d -and $d.Year -gt 2000) { $d.ToString('o') } else { $null } }";

  return {
    uri: `${TASK_PATH}${name}`,
    name,

    /**
     * Read-only. { sid, account, exists, state?, lastRunTime?, lastTaskResult?, nextRunTime?,
     * xml? }. A task another user registered may be invisible, which reads as missing.
     */
    query() {
      return runJson(
        [
          iso,
          "$me = [Security.Principal.WindowsIdentity]::GetCurrent()",
          "$r = [ordered]@{ sid = $me.User.Value; account = $me.Name; exists = $false }",
          "$t = Get-ScheduledTask -TaskPath $tp -TaskName $tn -ErrorAction SilentlyContinue",
          "if ($t) {",
          "  $i = $t | Get-ScheduledTaskInfo",
          '  $r.exists = $true; $r.state = "$($t.State)"',
          "  $r.lastRunTime = & $fmt $i.LastRunTime; $r.lastTaskResult = $i.LastTaskResult",
          "  $r.nextRunTime = & $fmt $i.NextRunTime",
          "  $r.xml = Export-ScheduledTask -TaskPath $tp -TaskName $tn",
          "}",
          "$r | ConvertTo-Json -Compress",
        ],
        "Reading the task"
      );
    },

    /** Registers `xml` in place; resolves the definition Windows stored. */
    async register(xml) {
      const r = await runJson(
        [
          `Register-ScheduledTask -TaskPath $tp -TaskName $tn -Xml (${fromB64(xml)}) -Force | Out-Null`,
          "@{ xml = (Export-ScheduledTask -TaskPath $tp -TaskName $tn) } | ConvertTo-Json -Compress",
        ],
        "Registering the task"
      );
      return r.xml;
    },

    async unregister() {
      const r = await runJson(
        [
          "$removed = $false",
          "if (Get-ScheduledTask -TaskPath $tp -TaskName $tn -ErrorAction SilentlyContinue) {",
          "  Unregister-ScheduledTask -TaskPath $tp -TaskName $tn -Confirm:$false; $removed = $true",
          "}",
          "@{ removed = $removed } | ConvertTo-Json -Compress",
        ],
        "Removing the task"
      );
      return r.removed === true;
    },

    async start() {
      await runJson(
        [
          "Start-ScheduledTask -TaskPath $tp -TaskName $tn",
          "@{ started = $true } | ConvertTo-Json -Compress",
        ],
        "Starting the task"
      );
      return true;
    },

    /**
     * For each folder, the physical disk it's on (number and name) and the volume's label, so the
     * page can warn when the backups live on the same disk as the data. Unknown → null.
     */
    async disks(folders) {
      const lines = [
        "$out = @{}",
        `foreach ($p in @(${folders.map((f) => fromB64(f)).join(", ")})) {`,
        "  $e = $null",
        "  try {",
        "    $root = [IO.Path]::GetPathRoot($p)",
        "    if ($root -match '^([A-Za-z]):') {",
        "      $letter = $Matches[1]",
        "      $part = Get-Partition -DriveLetter $letter -ErrorAction Stop",
        "      $disk = Get-Disk -Number $part.DiskNumber -ErrorAction Stop",
        "      $vol = Get-Volume -DriveLetter $letter -ErrorAction SilentlyContinue",
        '      $e = @{ disk = [int]$part.DiskNumber; diskName = "$($disk.FriendlyName)"; label = "$($vol.FileSystemLabel)"; bus = "$($disk.BusType)" }',
        "    }",
        "  } catch { $e = $null }",
        "  $out[$p] = $e",
        "}",
        "$out | ConvertTo-Json -Compress -Depth 3",
      ];
      return runJson(lines, "Reading the disks");
    },
  };
}

module.exports = { createScheduleTask, runPowerShell, TaskError };
