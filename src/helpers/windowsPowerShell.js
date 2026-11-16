// The environment for a Windows PowerShell 5.1 (powershell.exe) child process.
//
// PowerShell 7 puts its own module folders first in PSModulePath, and a process
// started from a pwsh session (`npm run dev`, or the app opened from a pwsh
// terminal) passes that on. Windows PowerShell then autoloads PowerShell 7's
// modules: Microsoft.PowerShell.Security fails to load, so Get-Acl stops a
// script under $ErrorActionPreference = 'Stop', and Expand-Archive from
// PowerShell 7's Microsoft.PowerShell.Archive exits 0 without extracting.
// Without the variable, Windows PowerShell builds its default module path, as it
// does when Explorer starts the app.
function windowsPowerShellEnv(extra = {}, env = process.env) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== "psmodulepath") result[key] = value;
  }
  return { ...result, ...extra };
}

module.exports = { windowsPowerShellEnv };
