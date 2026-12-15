// Reads the renderer's settings (localStorage) for a backup. localStorage is only consistent
// inside the browser, so a hidden window loads backup-reader.html (beside this file), a static
// page of the app's own origin with no app code in it, and main reads the keys through
// executeJavaScript: first their names, then the values of the portable ones only. A
// non-portable value never leaves the page. Every file:// page shares the packaged app's
// localStorage; in development Vite serves the page from its root (src/).

const { pathToFileURL } = require("url");

const READ_TIMEOUT_MS = 10_000;
// A profile that has been set up always has it; an empty read means the wrong origin.
const PROFILE_MARKER = "onboardingCompleted";
const PAGE = "backup-reader.html";

function readerTarget({ isDevelopment, devServerUrl, path }) {
  if (isDevelopment) return { url: new URL(`helpers/backup/${PAGE}`, devServerUrl).href };
  const file = path.join(__dirname, PAGE);
  return { file, url: pathToFileURL(file).href };
}

function createSettingsReader({
  BrowserWindow,
  target,
  isPortableKey,
  timeoutMs = READ_TIMEOUT_MS,
  log = () => {},
}) {
  let pending = null;

  async function readOnce() {
    const win = new BrowserWindow({
      show: false,
      width: 200,
      height: 100,
      skipTaskbar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    let timer;
    try {
      const work = (async () => {
        if (target.file) await win.loadFile(target.file);
        else await win.loadURL(target.url);
        const loaded = win.webContents.getURL();
        if (loaded.toLowerCase() !== target.url.toLowerCase()) {
          log("Backup settings reader loaded an unexpected page", {});
          return null;
        }
        const names = await win.webContents.executeJavaScript(
          "(() => { const n = []; for (let i = 0; i < localStorage.length; i++) n.push(localStorage.key(i)); return n; })()",
          true
        );
        if (!Array.isArray(names) || !names.includes(PROFILE_MARKER)) return null;
        const portable = names.filter((n) => typeof n === "string" && isPortableKey(n));
        const values = await win.webContents.executeJavaScript(
          `((keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])))(${JSON.stringify(portable)})`,
          true
        );
        // Every name, so unrecognized ones can be reported; values only for portable keys.
        const localStorage = Object.fromEntries(
          names.filter((n) => typeof n === "string").map((n) => [n, ""])
        );
        for (const [k, v] of Object.entries(values ?? {}))
          if (typeof v === "string") localStorage[k] = v;
        return { localStorage };
      })();
      return await Promise.race([
        work,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            log("Backup settings reader timed out", {});
            resolve(null);
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      log("Backup settings reader failed", { error: error?.message });
      return null;
    } finally {
      clearTimeout(timer);
      if (!win.isDestroyed()) win.destroy();
    }
  }

  return {
    /** `{ localStorage }` or null when the settings can't be read. One read at a time. */
    read() {
      if (!pending) pending = readOnce().finally(() => (pending = null));
      return pending;
    },
  };
}

module.exports = { createSettingsReader, readerTarget, PROFILE_MARKER };
